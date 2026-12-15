import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { scoreProject } from "../lib/score.js";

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
