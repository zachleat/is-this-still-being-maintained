// ---------------------------------------------------------------------------
// The "Needs maintenance" score. This is the knob-turning heart of the tool —
// it is intentionally small and transparent so you can tune it in config.json.
//
// Guiding idea:  a package needs maintenance when there is unaddressed work
// (open issues / PRs) AND nobody is addressing it (stale). Both conditions
// matter, so they MULTIPLY rather than add:
//
//   score = 100 * neglect * importance
//   neglect = staleness * demand
//
//   staleness   0..1       how long since a stable npm publish, and (less so) a prerelease or git push
//   demand      floor..1   how much open work is piling up (issues + PRs)
//   importance  floor..1   popularity, as a multiplier
//
// Consequences that fall out of the multiplication:
//   • A stable, "done" package (old, popular, but zero issues/PRs) scores LOW —
//     age alone isn't neglect if nobody needs anything. `demand` bottoms out at
//     `backlogFloor`.
//   • A freshly-released project scores ~0 no matter how big its backlog —
//     recent activity means the maintainer is engaged. `staleness` bottoms at 0.
//   • The top of the list is what you actually want: open work rotting on a
//     project nobody has touched in a long time.
//
// Higher score = needs attention more urgently.
// ---------------------------------------------------------------------------

const DAY = 24 * 60 * 60 * 1000;

const clamp01 = (n) => Math.max(0, Math.min(1, n));
const round = (n) => Math.round(n * 1000) / 1000;

function daysSince(iso, now) {
  if (!iso) return null;
  return (now - new Date(iso).getTime()) / DAY;
}

// log-scaled 0..1: `saturation` is the count at which the sub-score reaches ~1.
function logScale(count, saturation) {
  if (count <= 0) return 0;
  return clamp01(Math.log10(count + 1) / Math.log10(saturation + 1));
}

// Subtracts half a point per full 10% of each score, because a mean hides a few neglected packages among many zeros.
export function healthRatingFor(scores) {
  const penalty = scores.reduce((sum, score) => sum + Math.floor(score / 10) / 2, 0);
  return Math.max(0, 100 - penalty);
}

export function scoreProject(project, scoring, now = Date.now()) {
  const {
    backlogWeights,
    backlogFloor,
    fullyStaleDays,
    stalenessWeights = { stablePublish: 0.7, prereleasePublish: 0.2, push: 0.1 },
    issueTypeWeights = { bug: 1, feature: 0, task: 0.5, untyped: 1 },
    issuesSaturation,
    prsSaturation,
    vulnerabilitiesSaturation,
    securityWeight,
    downloadsSaturation,
    starsSaturation,
    importanceWeights,
    importanceFloor,
  } = scoring;

  const publishDays = daysSince(project.lastStablePublish, now);
  // Each signal includes the stronger ones before it, so a fresh release is never stale.
  const anyPublishDays = Math.min(
    publishDays ?? Infinity,
    daysSince(project.lastPublish, now) ?? Infinity,
  );
  const activityDays = Math.min(
    anyPublishDays,
    daysSince(project.pushedAt, now) ?? Infinity,
  );
  const ramp = (days) => clamp01(days / fullyStaleDays);
  // Unreleased commits don't reach npm consumers, so the stable publish dominates.
  const { stablePublish, prereleasePublish, push } = stalenessWeights;
  const staleness =
    publishDays === null
      ? ramp(activityDays)
      : (ramp(publishDays) * stablePublish +
          ramp(anyPublishDays) * prereleasePublish +
          ramp(activityDays) * push) /
        (stablePublish + prereleasePublish + push || 1);

  // Demand: log-scaled, weighted backlog of open issues + PRs. Zero open work ->
  // demand == floor.
  // GitHub only counts issues and PRs per repo, so monorepo packages without a root package split them evenly.
  const repoPackageCount = project.repoPackageCount || 1;
  // Each stock GitHub issue type carries its own weight, so a bug counts more
  // than a chore and a feature request counts as nothing.
  const bugIssues = project.openBugIssues ?? 0;
  const featureIssues = project.openFeatureIssues ?? 0;
  const taskIssues = project.openTaskIssues ?? 0;
  // The counts come from separate queries, so an inconsistent total can't go negative.
  const untypedIssues = Math.max(0, project.openIssues - bugIssues - featureIssues - taskIssues);
  const penalizedIssues =
    bugIssues * issueTypeWeights.bug +
    featureIssues * issueTypeWeights.feature +
    taskIssues * issueTypeWeights.task +
    untypedIssues * issueTypeWeights.untyped;
  const issuesSub = logScale(penalizedIssues / repoPackageCount, issuesSaturation);
  const prsSub = logScale(project.openPRs / repoPackageCount, prsSaturation);
  const bwSum = backlogWeights.openIssues + backlogWeights.openPRs || 1;
  const backlogSeverity =
    (issuesSub * backlogWeights.openIssues + prsSub * backlogWeights.openPRs) /
    bwSum;
  const demand = backlogFloor + (1 - backlogFloor) * backlogSeverity;

  const neglect = staleness * demand;

  // Security: open (runtime) vulnerability alerts as a SEPARATE term that
  // bypasses the staleness gate — an unpatched vuln is urgent even on an
  // actively-pushed repo. `securityWeight` caps how much it can drive the score.
  const securitySub = logScale(
    project.openVulnerabilities || 0,
    vulnerabilitiesSaturation,
  );
  const security = securitySub * securityWeight;

  // Attention needed = the worse of ongoing neglect or an open security problem.
  // An archived repo is an explicit "this is no longer maintained" declaration,
  // so nothing is being asked of it: it always scores 0, however big its backlog.
  // The neglect/security sub-scores are still reported for transparency.
  const attention = project.isArchived ? 0 : Math.max(neglect, security);

  // Importance blends two popularity signals, each log-scaled (both span many
  // orders of magnitude): npm downloads (weighted higher) and GitHub stars.
  const downloadsSub = logScale(project.downloads, downloadsSaturation);
  const starsSub = logScale(project.stars, starsSaturation);
  const iwSum = importanceWeights.downloads + importanceWeights.stars || 1;
  const popularity =
    (downloadsSub * importanceWeights.downloads +
      starsSub * importanceWeights.stars) /
    iwSum;
  const importance = importanceFloor + (1 - importanceFloor) * popularity;

  const score = 100 * attention * importance;

  return {
    score: Math.round(score * 10) / 10,
    breakdown: {
      activityDays: activityDays === Infinity ? null : Math.round(activityDays),
      publishDays: publishDays === null ? null : Math.round(publishDays),
      staleness: round(staleness),
      issuesSub: round(issuesSub),
      prsSub: round(prsSub),
      backlogSeverity: round(backlogSeverity),
      demand: round(demand),
      neglect: round(neglect),
      securitySub: round(securitySub),
      security: round(security),
      attention: round(attention),
      downloadsSub: round(downloadsSub),
      starsSub: round(starsSub),
      popularity: round(popularity),
      importance: round(importance),
    },
  };
}

const REPO_COUNTS = ["openIssues", "openBugIssues", "openFeatureIssues", "openTaskIssues", "closedIssues", "openPRs", "mergedPRs", "closedPRs"];

/**
 * Assign each repo's issue and PR counts to its root package, or, without one,
 * set `repoPackageCount` so its published workspace packages split the backlog.
 */
export function assignRepoCounts(projects, isReported = (p) => p.published) {
  const rootRepos = new Set();
  const packagesPerRepo = new Map();
  for (const p of projects) {
    // A deprecated or unreported root would hide the counts from the report.
    if (!p.workspacePath && !p.npmDeprecated && isReported(p)) rootRepos.add(p.nameWithOwner);
    if (p.published) {
      packagesPerRepo.set(p.nameWithOwner, (packagesPerRepo.get(p.nameWithOwner) ?? 0) + 1);
    }
  }
  return projects.map((p) => {
    if (!rootRepos.has(p.nameWithOwner)) {
      return { ...p, repoPackageCount: packagesPerRepo.get(p.nameWithOwner) ?? 1 };
    }
    const counts = p.workspacePath ? Object.fromEntries(REPO_COUNTS.map((key) => [key, 0])) : {};
    return { ...p, ...counts, repoPackageCount: 1 };
  });
}
