import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assignRepoCounts, healthRatingFor, scoreProject } from "../lib/score.js";

const { scoring } = JSON.parse(
  readFileSync(new URL("../config.sample.json", import.meta.url), "utf8"),
);
const now = Date.parse("2026-01-01T00:00:00Z");
const daysAgo = (days) => new Date(now - days * 24 * 60 * 60 * 1000).toISOString();
const staleness = ({ stable, prerelease, push }, overrides) => {
  const date = (days) => (days === undefined ? null : daysAgo(days));
  return scoreProject(
    {
      openIssues: 10,
      openPRs: 5,
      downloads: 1000,
      stars: 10,
      lastStablePublish: date(stable),
      lastPublish: date(prerelease ?? stable),
      pushedAt: date(push),
    },
    { ...scoring, ...overrides },
    now,
  ).breakdown.staleness;
};

test("a recent push only slightly offsets an old publish", () => {
  assert.equal(staleness({ stable: 730, push: 0 }), 0.9);
});

test("a recent prerelease offsets an old stable publish more than a push", () => {
  assert.equal(staleness({ stable: 730, prerelease: 0, push: 0 }), 0.7);
});

test("a recent stable publish is fresh even when the last push is old", () => {
  assert.equal(staleness({ stable: 0, push: 730 }), 0);
});

test("unpublished repos use the last push alone", () => {
  assert.equal(staleness({ push: 365 }), 0.5);
});

test("no activity dates at all is fully stale", () => {
  assert.equal(staleness({}), 1);
});

test("a signal can be ignored through stalenessWeights", () => {
  const stalenessWeights = { stablePublish: 1, prereleasePublish: 0, push: 0 };
  assert.equal(staleness({ stable: 365, push: 0 }, { stalenessWeights }), 0.5);
});

test("configs without stalenessWeights use the defaults", () => {
  assert.equal(staleness({ stable: 730, push: 0 }, { stalenessWeights: undefined }), 0.9);
});

test("audit findings outweigh an old publish with the same backlog", () => {
  const base = { openIssues: 10, openPRs: 5, downloads: 1000, stars: 10 };
  const old = { ...base, lastStablePublish: daysAgo(1460), pushedAt: daysAgo(1460) };
  const vulnerable = {
    ...base,
    lastStablePublish: daysAgo(0),
    pushedAt: daysAgo(0),
    openVulnerabilities: 3,
  };
  assert.ok(scoreProject(vulnerable, scoring, now).score > scoreProject(old, scoring, now).score);
});

test("monorepo packages split the repo backlog evenly", () => {
  const base = { downloads: 1000, stars: 10, lastStablePublish: daysAgo(730) };
  const shared = { ...base, openIssues: 40, openPRs: 8, repoPackageCount: 8 };
  const single = { ...base, openIssues: 5, openPRs: 1 };
  assert.equal(scoreProject(shared, scoring, now).score, scoreProject(single, scoring, now).score);
});

test("open feature requests are not penalized", () => {
  const base = { downloads: 1000, stars: 10, openPRs: 1, lastStablePublish: daysAgo(730) };
  const withFeatures = { ...base, openIssues: 12, openFeatureIssues: 7 };
  const bugsOnly = { ...base, openIssues: 5 };
  assert.equal(scoreProject(withFeatures, scoring, now).score, scoreProject(bugsOnly, scoring, now).score);
});

test("issue types weight the backlog", () => {
  const base = { downloads: 1000, stars: 10, openPRs: 1, lastStablePublish: daysAgo(730) };
  const score = (p) => scoreProject({ ...base, ...p }, scoring, now).score;
  // Untyped issues count as bugs, so typing an issue Bug changes nothing.
  assert.equal(score({ openIssues: 12, openBugIssues: 12 }), score({ openIssues: 12 }));
  // A task counts half, and a feature request counts as nothing.
  assert.equal(score({ openIssues: 12, openTaskIssues: 12 }), score({ openIssues: 6 }));
  assert.equal(score({ openIssues: 12, openFeatureIssues: 12 }), score({ openIssues: 0 }));
  // An inconsistent total can't push the backlog below zero.
  assert.equal(score({ openIssues: 2, openFeatureIssues: 9 }), score({ openIssues: 0 }));
});

test("a root package takes all of the repo's issue and PR counts", () => {
  const repo = { nameWithOwner: "a/b", openIssues: 16, closedIssues: 9, openPRs: 2, mergedPRs: 3, closedPRs: 1, published: true };
  const member = { ...repo, workspacePath: "packages/c" };
  const pick = (projects) => projects.map((p) => [p.openIssues, p.closedIssues, p.openPRs, p.repoPackageCount]);
  assert.deepEqual(pick(assignRepoCounts([member, { ...repo, workspacePath: null }])), [
    [0, 0, 0, 1],
    [16, 9, 2, 1],
  ]);
  const split = [[16, 9, 2, 2], [16, 9, 2, 2]];
  assert.deepEqual(pick(assignRepoCounts([member, member])), split);
  assert.deepEqual(pick(assignRepoCounts([member, { ...repo, npmDeprecated: true }])), split);
});

test("health rating loses half a point per full 10% of each score", () => {
  assert.equal(healthRatingFor([0, 9.9, 10, 20, 39.9]), 97);
  assert.equal(healthRatingFor(Array(21).fill(100)), 0);
  assert.equal(healthRatingFor([]), 100);
});
