#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import path from "node:path";

import {
  discoverRepos,
  fetchFilesAcrossRepos,
  fetchReleaseUrls,
} from "./lib/github.js";
import { auditPackages, pprAuditCounts } from "./lib/audit.js";
import { fetchCdnHistory } from "./lib/cdn.js";
import { setDryRun } from "./lib/fetch.js";
import {
  registryMetrics,
  fetchDownloads,
  fetchDownloadHistory,
  fetchDownloadsAllTime,
} from "./lib/npm.js";
import { scoreProject } from "./lib/score.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// --- arg parsing (node:util) ----------------------------------------------
function parseCliArgs() {
  const { values } = parseArgs({
    options: {
      config: { type: "string" },
      json: { type: "string" },
      limit: { type: "string" }, // parseArgs doesn't coerce; Number() below
      color: { type: "boolean" }, // --no-color sets false (allowNegative)
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowNegative: true,
  });
  return {
    ...values,
    limit: values.limit === undefined ? undefined : Number(values.limit),
  };
}

const HELP = `is-this-still-being-maintained — score your OSS packages by maintenance need

Usage: node index.js [options]

Options:
  --config <path>   Config file (default: ./config.json)
  --json <path>     Write full results as JSON (default: ./docs/report.json)
  --limit <n>       Only print the top N rows to the table
  --dry-run         Print the table only — write nothing to disk (no JSON, no cache)
  --no-color        Disable ANSI colors
  -h, --help        Show this help

Requires a GitHub token via \`gh auth login\`, or GITHUB_TOKEN / GH_TOKEN.`;

// --- concurrency-limited map ----------------------------------------------
async function mapPool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return results;
}

// --- output ----------------------------------------------------------------
const useColor = (on) => (code, s) => (on ? `\x1b[${code}m${s}\x1b[0m` : s);

function scoreColor(score) {
  if (score >= 60) return "31"; // red
  if (score >= 30) return "33"; // yellow
  return "32"; // green
}

function fmtCount(n) {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1) + "k";
  return String(n);
}

function fmtThousands(n) {
  if (n < 1_000) return String(n);
  return (n / 1_000).toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + "k";
}

function fmtDate(iso) {
  return iso ? iso.slice(0, 10) : "—";
}

function renderTable(rows, color, limit) {
  const c = useColor(color);
  const shown = limit ? rows.slice(0, limit) : rows;

  const cols = [
    { h: "Score", w: 6, get: (r) => r.score.toFixed(1), align: "right" },
    { h: "Package", w: 32, get: (r) => r.packageName || r.nameWithOwner },
    { h: "Downloads", w: 10, get: (r) => fmtThousands(r.downloads), align: "right" },
    { h: "Stars", w: 6, get: (r) => fmtCount(r.stars), align: "right" },
    { h: "Last publish", w: 12, get: (r) => fmtDate(r.lastPublish) },
    { h: "Issues", w: 6, get: (r) => String(r.openIssues), align: "right" },
    { h: "PRs", w: 4, get: (r) => String(r.openPRs), align: "right" },
    {
      h: "Vulns",
      w: 5,
      get: (r) =>
        r.openVulnerabilities === null ? "—" : String(r.openVulnerabilities),
      align: "right",
    },
  ];

  const pad = (s, w, align) => {
    if (s.length > w) s = s.slice(0, w - 1) + "…";
    return align === "right" ? s.padStart(w) : s.padEnd(w);
  };

  const header = cols.map((col) => pad(col.h, col.w, col.align)).join("  ");
  console.log(c("1", header));
  console.log(c("2", "-".repeat(header.length)));

  for (const r of shown) {
    // Strike per cell (gaps included), since each colored cell's reset would end a row-wide strike.
    const strike = r.isArchived || r.npmDeprecated ? "9" : "";
    const style = (code, s) =>
      code || strike ? c([strike, code].filter(Boolean).join(";"), s) : s;
    const line = cols
      .map((col) => {
        const cell = pad(col.get(r), col.w, col.align);
        if (col.h === "Score") return style(scoreColor(r.score), cell);
        if (col.h === "Vulns" && r.openVulnerabilities > 0)
          return style("31", cell); // red — an open security problem
        return style("", cell);
      })
      .join(style("", "  "));
    console.log(line);
  }

  if (limit && rows.length > limit) {
    console.log(c("2", `\n… and ${rows.length - limit} more (see JSON report)`));
  }
}

// Pick the one "source" entry for each npm package name, returning a Set of the
// winning entry objects (compared by reference, so a workspace monorepo whose
// members all share one nameWithOwner still resolves per-package). The dedup
// exists only to collapse duplicates — many repos generated from a template
// (e.g. eleventy-base-blog) share a package.json name. Rules:
//   - a package claimed by a SINGLE entry is always kept. npm's `repository`
//     field often lags a GitHub rename (e.g. 11ty/eleventy-img -> 11ty/image),
//     so a mismatch there must not drop the only repo that publishes it;
//   - when SEVERAL repos claim the same name, prefer the one npm names in its
//     `repository` field; if none match, keep the most-starred as canonical.
function selectSourceRepos(withMeta) {
  const groups = new Map(); // packageName -> [entry]
  for (const entry of withMeta) {
    if (!entry.meta) continue; // unpublished / errored — nothing to attribute
    const key = entry.repo.packageName;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }

  const winners = new Set();
  for (const entries of groups.values()) {
    let winner;
    if (entries.length === 1) {
      winner = entries[0];
    } else {
      const repoUrl = entries[0].meta.repository?.toLowerCase();
      winner =
        (repoUrl &&
          entries.find(
            (e) => e.repo.nameWithOwner.toLowerCase() === repoUrl,
          )) ||
        [...entries].sort((a, b) => b.repo.stars - a.repo.stars)[0];
    }
    winners.add(winner);
  }
  return winners;
}

// Bucket sorted ISO publish dates into a dense per-month release count series,
// from the first month to the last — the numbers you feed a sparkline.
function monthlyReleaseCounts(sortedDates) {
  if (!sortedDates.length) return { start: null, counts: [] };
  const ym = (d) => d.slice(0, 7); // "YYYY-MM"
  const idx = (s) => {
    const [y, m] = s.split("-").map(Number);
    return y * 12 + (m - 1);
  };
  const start = ym(sortedDates[0]);
  const startIdx = idx(start);
  const endIdx = idx(ym(sortedDates[sortedDates.length - 1]));
  const counts = new Array(endIdx - startIdx + 1).fill(0);
  for (const d of sortedDates) counts[idx(ym(d)) - startIdx]++;
  return { start, counts };
}

// Dense monthly series from a Map<"YYYY-MM", total>, running to `lastYm`.
// Ends at the last COMPLETE month on purpose: the current month is always
// partial, so including it would render as a misleading final dip — and it also
// keeps the committed file stable until a month actually rolls over.
function denseMonthly(byMonth, lastYm) {
  const idx = (ym) => {
    const [y, m] = ym.split("-").map(Number);
    return y * 12 + (m - 1);
  };
  const keys = [...byMonth.keys()].filter((k) => k <= lastYm).sort();
  if (!keys.length) return { start: null, counts: [] };
  const startIdx = idx(keys[0]);
  const counts = new Array(idx(lastYm) - startIdx + 1).fill(0);
  for (const k of keys) counts[idx(k) - startIdx] = byMonth.get(k);
  return { start: keys[0], counts };
}

// --- main ------------------------------------------------------------------
async function main() {
  const args = parseCliArgs();
  if (args.help) {
    console.log(HELP);
    return;
  }

  const color = args.color !== false && process.stdout.isTTY;
  const c = useColor(color);

  // --dry-run: print the report but leave the filesystem untouched — no JSON
  // output and no cache writes (the cache is still *read*, so it's still fast).
  const skipWrite = Boolean(args["dry-run"]);
  setDryRun(skipWrite);

  const configPath = path.resolve(args.config || path.join(__dirname, "config.json"));
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const {
    githubUsers = [],
    githubOrgs = [],
    npmMaintainers = [],
    monitor = [],
    exclude = [],
    alwaysInclude = [],
    alwaysIncludePackages = [],
    options = {},
    scoring,
  } = config;

  const monitorSet = new Set(monitor);
  const excludeSet = new Set(exclude);
  const keepSet = new Set(alwaysInclude); // by "owner/repo"
  const pkgKeepSet = new Set(alwaysIncludePackages); // by npm package name
  // npm usernames that count as "yours". When set, a package is only attributed
  // to you if one of these is a current maintainer — so a repo that shares a name
  // with someone else's npm package (e.g. eleventy-base-blog) isn't misattributed.
  const ownerSet = new Set(npmMaintainers.map((s) => s.toLowerCase()));
  const isOwned = (meta) =>
    ownerSet.size === 0 ||
    (meta?.maintainers ?? []).some((m) => ownerSet.has(m.toLowerCase()));

  const cacheDuration = options.cacheDuration || "1h";

  console.error(
    c("2", `Discovering repos for ${[...githubUsers, ...githubOrgs].join(", ")}…`),
  );
  const repos = await discoverRepos(githubUsers, githubOrgs, {
    duration: cacheDuration,
  });

  // A repo can opt itself in via its own package.json, instead of growing the
  // centralized `alwaysInclude` list in config.json for every occasional
  // project (demos, one-offs) worth tracking anyway. Folded into `keepSet` so
  // it gets the exact same bypass as `alwaysInclude` everywhere that matters:
  // the candidate filter, dedup, and the publishedOnly gate.
  const OPT_IN_FIELD = "is-this-still-being-maintained";
  for (const r of repos) {
    if (r.packageJson?.[OPT_IN_FIELD] === true) keepSet.add(r.nameWithOwner);
  }

  // Filter down to the things worth scoring. `exclude` always wins;
  // `alwaysInclude` then forces a repo through, bypassing the automatic filters
  // below (archived, private package.json, monitor allowlist, no package.json).
  const candidates = repos.filter((r) => {
    if (excludeSet.has(r.nameWithOwner)) return false;
    if (keepSet.has(r.nameWithOwner)) return true;
    if (r.packageName && pkgKeepSet.has(r.packageName)) return true;
    // Archived repos are kept (and flagged `isArchived`) so their npm publishing
    // and download stats still count — archiving retires the repo, not the package.
    if (r.isFork || r.isPrivate || r.isDisabled) return false;
    // A `"private": true` package.json normally drops the entry, but a GitHub
    // template repo is worth tracking on its own GitHub signals — and declaring
    // `workspaces` conventionally makes the root private. Workspace members
    // never carry `isTemplate`, so private members are still filtered here.
    if (r.isPrivatePackage && !r.isTemplate) return false;
    if (monitorSet.size > 0 && !monitorSet.has(r.nameWithOwner)) return false;
    // Template repos are worth tracking even without a package.json / npm release.
    if (!r.packageName && !options.includeReposWithoutPackageJson && !r.isTemplate)
      return false;
    return true;
  });

  // Warn about allowlist entries that matched nothing (typo catcher).
  const discoveredNames = new Set(repos.map((r) => r.nameWithOwner));
  for (const name of keepSet) {
    if (!discoveredNames.has(name)) {
      console.error(
        c("33", `alwaysInclude: "${name}" matched no discovered repo`),
      );
    }
  }
  const discoveredPackages = new Set(
    repos.map((r) => r.packageName).filter(Boolean),
  );
  for (const name of pkgKeepSet) {
    if (!discoveredPackages.has(name)) {
      console.error(
        c("33", `alwaysIncludePackages: "${name}" matched no discovered package`),
      );
    }
  }

  const period = options.downloadsPeriod || "last-month";

  // Phase 1: registry metadata (publish dates) — one request per package,
  // concurrent, since the registry CDN tolerates it.
  console.error(
    c("2", `Fetching npm publish info for ${candidates.length} package(s)…`),
  );
  const withMeta = await mapPool(
    candidates,
    options.concurrency || 8,
    async (repo) => {
      if (!repo.packageName) return { repo, meta: null, error: null };
      try {
        const meta = await registryMetrics(repo.packageName, cacheDuration);
        return { repo, meta, error: null };
      } catch (err) {
        return { repo, meta: null, error: err.message };
      }
    },
  );

  // Resolve which entry is the canonical source for each package name (dedup).
  // An entry counts as a source if it won its package's group, or if its repo is
  // allowlisted (force-included, so dedup can't drop it).
  const winners = selectSourceRepos(withMeta);
  const isSource = (entry) =>
    winners.has(entry) ||
    keepSet.has(entry.repo.nameWithOwner) ||
    pkgKeepSet.has(entry.repo.packageName);

  const publishedEntries = withMeta.filter(
    (x) => x.meta && isSource(x) && isOwned(x.meta),
  );
  const publishedNames = publishedEntries.map((x) => x.repo.packageName);

  // Security: audit each published package's resolved dependency tree for known
  // vulnerabilities (deps.dev + OSV.dev — no auth required). This measures what
  // consumers actually install, so devDependencies are excluded by construction.
  // A prerelease ahead of `latest` is audited too, in the same pass.
  const auditTargets = publishedEntries.flatMap((x) =>
    [x.meta.latestVersion, x.meta.prereleaseVersion]
      .filter(Boolean)
      .map((version) => ({ name: x.repo.packageName, version })),
  );
  console.error(
    c("2", `Auditing dependencies for ${auditTargets.length} published package(s)…`),
  );
  const vulnByPackage = await auditPackages(auditTargets, {
    duration: cacheDuration,
    concurrency: options.concurrency || 8,
  });
  const pprCounts = await pprAuditCounts(options.pprFrameworks ?? ["11ty"]);
  // PPR's count wins only when it audited the same stable version this report does.
  const pprFor = (name, version) => {
    const p = pprCounts.get(name);
    return p && p.version === version ? p : null;
  };

  // One lookup per distinct version: the last publish plus each recent publish.
  const releaseKey = (repo, version) =>
    `${repo.nameWithOwner}\0${repo.packageName}\0${version}`;
  const releaseRequests = publishedEntries.flatMap((x) => {
    const versions = new Map(
      (x.meta.recentPublishes ?? []).map((p) => [p.version, p.repository]),
    );
    if (x.meta.lastPublishVersion && !versions.has(x.meta.lastPublishVersion)) {
      versions.set(x.meta.lastPublishVersion, x.meta.repository);
    }
    // Look up each version's release in the repo it was published from.
    return [...versions].map(([version, source]) => {
      const repo = source || x.repo.nameWithOwner;
      const sameRepo = repo.toLowerCase() === x.repo.nameWithOwner.toLowerCase();
      return {
        key: releaseKey(x.repo, version),
        repo,
        packageName: x.repo.packageName,
        version,
        workspacePath: sameRepo ? x.repo.workspacePath : null,
      };
    });
  });
  console.error(
    c("2", `Fetching GitHub releases for ${releaseRequests.length} published version(s)…`),
  );
  const releaseUrls = await fetchReleaseUrls(releaseRequests, {
    duration: cacheDuration,
  });

  // Phase 2: download counts — one bulk pass for every published package, so we
  // don't hammer (and get throttled by) the strict downloads API.
  console.error(
    c("2", `Fetching npm downloads for ${publishedNames.length} published package(s)…`),
  );
  const { counts: downloads, errors: downloadErrors } = await fetchDownloads(
    publishedNames,
    period,
    cacheDuration,
  );
  const downloadErrorNames = new Map(
    downloadErrors.map((e) => [e.name, e.message]),
  );

  console.error(
    c("2", `Fetching all-time npm downloads for ${publishedNames.length} published package(s)…`),
  );
  const outputDir = options.outputDir || "docs";
  // path.resolve (not join) so an absolute `outputDir` is honored rather than
  // being appended to the cwd.
  const jsonPath = args.json
    ? path.resolve(args.json)
    : path.resolve(outputDir, "report.json");

  // Completed years are committed here so they're never refetched.
  const byYearPath = path.join(path.dirname(jsonPath), "report-downloads-by-year.json");
  let prevByYear = {};
  try {
    prevByYear = JSON.parse(await readFile(byYearPath, "utf8"));
  } catch {
    /* none yet — every year is fetched */
  }
  const { totals: downloadsAllTime, byYear } = await fetchDownloadsAllTime(
    publishedEntries.map((x) => ({
      name: x.repo.packageName,
      since: x.meta.firstPublish,
    })),
    { duration: cacheDuration, byYear: prevByYear },
  );
  if (!skipWrite) {
    const sorted = Object.fromEntries(
      Object.keys(byYear).sort().map((name) => [name, byYear[name]]),
    );
    await mkdir(path.dirname(byYearPath), { recursive: true });
    await writeFile(byYearPath, JSON.stringify(sorted, null, 2) + "\n");
  }

  // Load the previous report up front: it carries forward per-package score
  // history, and — when a downloads lookup fails — the last known download count,
  // so a transient npm error doesn't overwrite a real number with 0. Reading it
  // before scoring means the carried-forward value also feeds `importance`.
  let prevReport = null;
  try {
    prevReport = JSON.parse(await readFile(jsonPath, "utf8"));
  } catch {
    /* no prior report — histories and download fallbacks start fresh */
  }
  const prevByName = new Map(
    (prevReport?.projects ?? [])
      .filter((p) => p.packageName)
      .map((p) => [p.packageName, p]),
  );

  // Web-component heuristic: fetch each package's `main` entry file (from
  // package.json, defaulting to index.js) and look for signs of a custom
  // element registration (see the two ANDed patterns below — this repo IS one
  // of the scanned projects, since its own `main` defaults to this file, so the
  // patterns are deliberately built to avoid matching their own description).
  // Batched across repos so this is a few requests, not one per package.
  const wcRequests = [];
  for (const { repo } of withMeta) {
    const pkg = repo.packageJson;
    if (!repo.packageName || !pkg) continue;
    const main = String(pkg.main || "index.js").replace(/^\.\//, "");
    const path = repo.workspacePath ? `${repo.workspacePath}/${main}` : main;
    wcRequests.push({ key: repo, repo: repo.nameWithOwner, path });
  }
  const mainFileTexts = wcRequests.length
    ? await fetchFilesAcrossRepos(wcRequests, { duration: cacheDuration })
    : new Map();
  // Two separate patterns, ANDed together: one for the API name, one for an
  // open paren following the word "define". Neither pattern's own source
  // spells out the full call, and the second is built from concatenated parts
  // so that exact substring never appears in this file either — otherwise this
  // very check (or a future comment/README example quoting the real call)
  // would make this tool flag its own repo as a web component.
  const customElementsPattern = new RegExp("customElements");
  const defineCallPattern = new RegExp("define" + "\\(");
  const isWebComponent = (repo) => {
    const text = mainFileTexts.get(repo);
    if (!text) return false;
    return customElementsPattern.test(text) && defineCallPattern.test(text);
  };

  const unscored = withMeta.map((entry) => {
    const { repo, meta, error } = entry;
    const source = meta ? isSource(entry) : false;
    const owned = isOwned(meta);
    const downloadError =
      meta && source && owned
        ? downloadErrorNames.get(repo.packageName)
        : null;
    // Freshly fetched count, and the previous report's value as a fallback for
    // when this run's lookup failed (same period only — a different
    // `downloadsPeriod` isn't comparable).
    const freshDownloads = downloadError
      ? null
      : downloads.get(repo.packageName) ?? null;
    const prevProject = prevByName.get(repo.packageName);
    const staleDownloads =
      prevProject?.downloadsPeriod === period ? prevProject.downloads : null;
    const npmStatus = error
      ? "error"
      : meta
        ? !source
          ? "not-source"
          : !owned
            ? "not-owned"
            : downloadError
              ? "downloads-error"
              : "published"
        : repo.packageName
          ? "unpublished"
          : "no-package";

    // Only surface npm-derived fields when the package is genuinely this repo's
    // (published + owned + the source). Otherwise (e.g. a template repo that
    // shares a name with someone else's package) `npm` is null and the project
    // is scored on GitHub activity alone.
    const published = Boolean(meta) && source && owned;
    const npm = published ? meta : null;

    const project = {
      nameWithOwner: repo.nameWithOwner,
      owner: repo.nameWithOwner.split("/")[0],
      url: repo.url,
      homepageUrl: repo.homepageUrl || null,
      workspacePath: repo.workspacePath || null,
      packageName: repo.packageName || null,
      isArchived: repo.isArchived,
      isPinned: repo.isPinned,
      isTemplate: repo.isTemplate,
      isWebComponent: isWebComponent(repo),
      // npm's description when published; otherwise fall back to the GitHub repo
      // description, so templates and unpublished repos still get one.
      description: npm?.description || repo.description || null,
      sourceRepo: npm?.repository || null,
      stars: repo.stars,
      openIssues: repo.openIssues,
      closedIssues: repo.closedIssues,
      openPRs: repo.openPRs,
      mergedPRs: repo.mergedPRs,
      closedPRs: repo.closedPRs,
      // Known-vulnerable dependencies in the published package's resolved tree.
      // Only meaningful for actual npm packages, so templates / unpublished
      // repos / docs sites report null.
      openVulnerabilities: published
        ? pprFor(repo.packageName, npm?.latestVersion)?.total ??
          vulnByPackage.get(`${repo.packageName}@${npm?.latestVersion}`)
            ?.vulnerabilities ?? null
        : null,
      auditSource: published
        ? pprFor(repo.packageName, npm?.latestVersion) ? "ppr" : "deps.dev"
        : null,
      // Same count for the highest prerelease ahead of `latest`; reported only, not scored.
      prereleaseVulnerabilities:
        published && npm?.prereleaseVersion
          ? vulnByPackage.get(`${repo.packageName}@${npm.prereleaseVersion}`)
              ?.vulnerabilities ?? null
          : null,
      // Production dependency weight (devDependencies excluded): the count
      // declared in package.json, and the full resolved transitive tree.
      // Reported only — deliberately not part of the score.
      productionDependencies: npm?.productionDependencies ?? null,
      transitiveDependencies: published
        ? vulnByPackage.get(`${repo.packageName}@${npm?.latestVersion}`)
            ?.transitiveDependencies ?? null
        : null,
      repoCreatedAt: repo.repoCreatedAt || null,
      pushedAt: repo.pushedAt,
      lastPublish: npm?.lastPublish || null,
      lastPublishVersion: npm?.lastPublishVersion || null,
      recentPublishes: (npm?.recentPublishes ?? []).map((p) => ({
        version: p.version,
        date: p.date,
        releaseUrl: releaseUrls.get(releaseKey(repo, p.version)) ?? null,
      })),
      releaseUrl:
        published && npm?.lastPublishVersion
          ? releaseUrls.get(releaseKey(repo, npm.lastPublishVersion)) ?? null
          : null,
      lastStablePublish: npm?.lastStablePublish || null,
      lastStablePublishVersion: npm?.lastStablePublishVersion || null,
      firstPublish: npm?.firstPublish || null,
      latestVersion: npm?.latestVersion || null,
      npmDeprecated: npm?.npmDeprecated ?? null,
      publishCount: npm?.publishCount ?? null,
      prereleaseVersion: npm?.prereleaseVersion || null,
      prerelease: npm?.prerelease || false,
      // On a failed lookup keep the previous report's number rather than
      // overwriting a real value with 0 (which would also deflate `importance`).
      // `downloadsKnown: false` marks it as carried forward, not freshly fetched.
      downloads: published ? freshDownloads ?? staleDownloads ?? 0 : 0,
      downloadsKnown: published && !downloadError,
      downloadsPeriod: period,
      // Null (not 0) when unpublished or any year's lookup failed.
      downloadsAllTime: published
        ? downloadsAllTime.get(repo.packageName) ?? null
        : null,
      downloadsAllTimeKnown: published && downloadsAllTime.has(repo.packageName),
      published,
      npmStatus,
      npmError: error || (downloadError ? `downloads: ${downloadError}` : null),
    };

    return project;
  });

  const packagesPerRepo = new Map();
  for (const p of unscored) {
    if (!p.published) continue;
    packagesPerRepo.set(p.nameWithOwner, (packagesPerRepo.get(p.nameWithOwner) ?? 0) + 1);
  }
  const projects = unscored.map((p) => {
    const project = { ...p, repoPackageCount: packagesPerRepo.get(p.nameWithOwner) ?? 1 };
    return { ...project, ...scoreProject(project, scoring) };
  });

  projects.sort((a, b) => b.score - a.score);

  // Status summary is computed over *everything* discovered, so excluded
  // packages are still accounted for.
  const tally = projects.reduce((m, p) => {
    m[p.npmStatus] = (m[p.npmStatus] || 0) + 1;
    return m;
  }, {});

  // By default only report packages actually published to npm; a repo with a
  // package.json but no npm release (demos, starters) is dropped. Note that
  // "downloads-error" packages ARE published, so they're kept.
  const publishedOnly = options.publishedOnly !== false;
  const reported = publishedOnly
    ? projects.filter(
        (p) =>
          p.published ||
          p.isTemplate ||
          keepSet.has(p.nameWithOwner) ||
          pkgKeepSet.has(p.packageName),
      )
    : projects;

  // Table -> stdout, worst-first by score.
  renderTable(reported, color, args.limit);

  // JSON -> file, sorted alphabetically so it's stable to commit to source
  // control: each package keeps the same line across runs, and diffs show real
  // metric changes rather than churn from shifting score ranks.
  const sorted = [...reported].sort((a, b) =>
    (a.packageName || a.nameWithOwner).localeCompare(
      b.packageName || b.nameWithOwner,
      "en",
      { sensitivity: "base" },
    ),
  );
  const generatedAt = new Date().toISOString();

  // Cumulative Health Rating (0–100, higher = better maintained): the plain mean
  // of per-package health (100 − score), counting every package equally.
  // Deliberately NOT download-weighted — npm downloads are power-law distributed,
  // so a handful of mega-packages would own the score and a long tail of
  // abandoned packages would barely register. Each package's own `score` already
  // scales by importance, so popularity is still represented.
  const healthRaw = sorted.length
    ? sorted.reduce((sum, p) => sum + (100 - p.score), 0) / sorted.length
    : 100;
  const healthRating = Math.round(healthRaw * 10) / 10;

  // Per-package neglect-score history, from the previous report loaded earlier:
  // keep the last 10 scores. If that report was generated on the same calendar
  // day, replace its newest entry (so same-day reruns don't pile up); else append.
  const prevHistory = new Map();
  let prevHealthHistory = [];
  const prevWeekly = new Map();
  let sameDay = false;
  // Monday (UTC) of the ISO week containing `iso`, as YYYY-MM-DD.
  const weekStart = (iso) => {
    const d = new Date(iso.slice(0, 10));
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    return d.toISOString().slice(0, 10);
  };
  const scoreHistoryWeeklyEnd = weekStart(generatedAt);
  const sameWeek = prevReport?.scoreHistoryWeeklyEnd === scoreHistoryWeeklyEnd;
  {
    const prev = prevReport;
    if (prev) {
      sameDay = prev.generatedAt?.slice(0, 10) === generatedAt.slice(0, 10);
      if (Array.isArray(prev.healthRatingHistory)) {
        prevHealthHistory = prev.healthRatingHistory;
      }
      for (const p of prev.projects || []) {
        if (p.packageName && Array.isArray(p.scoreHistory)) {
          prevHistory.set(p.packageName, p.scoreHistory);
        }
        if (p.packageName && Array.isArray(p.scoreHistoryWeekly)) {
          prevWeekly.set(p.packageName, p.scoreHistoryWeekly);
        }
      }
    }
  }
  const appendOrReplace = (history, value) => {
    const next = [...history];
    if (sameDay && next.length) next[next.length - 1] = value;
    else next.push(value);
    return next.slice(-10);
  };
  for (const p of sorted) {
    p.scoreHistory = appendOrReplace(prevHistory.get(p.packageName) || [], p.score);
    // Last score of each ISO week, 26 weeks.
    const weekly = [...(prevWeekly.get(p.packageName) || [])];
    if (sameWeek && weekly.length) weekly[weekly.length - 1] = p.score;
    else weekly.push(p.score);
    p.scoreHistoryWeekly = weekly.slice(-26);
  }
  const healthRatingHistory = appendOrReplace(prevHealthHistory, healthRating);

  // Archived repos with no project of their own (e.g. superseded by a monorepo) still hold stars and history worth totaling.
  const reportedRepos = new Set(sorted.map((p) => p.nameWithOwner));
  const archivedRepos = repos
    .filter(
      (r) =>
        r.isArchived &&
        !r.workspacePath &&
        !r.isFork &&
        !r.isPrivate &&
        !r.isDisabled &&
        !excludeSet.has(r.nameWithOwner) &&
        !reportedRepos.has(r.nameWithOwner),
    )
    .map((r) => ({
      nameWithOwner: r.nameWithOwner,
      url: r.url,
      stars: r.stars,
      closedIssues: r.closedIssues,
      mergedPRs: r.mergedPRs,
      closedPRs: r.closedPRs,
    }))
    .sort((a, b) => a.nameWithOwner.localeCompare(b.nameWithOwner, "en", { sensitivity: "base" }));

  const report = {
    generatedAt,
    healthRating,
    healthRatingHistory,
    scoreHistoryWeeklyEnd,
    config: { githubUsers, githubOrgs, scoring, publishedOnly },
    count: sorted.length,
    projects: sorted,
    archivedRepos,
  };
  if (!skipWrite) {
    await mkdir(path.dirname(jsonPath), { recursive: true });
    await writeFile(jsonPath, JSON.stringify(report, null, 2) + "\n");
  }

  // Companion files: npm release timelines for sparklines.
  const metaByName = new Map();
  for (const { repo, meta } of withMeta) {
    if (meta?.versionDates?.length) metaByName.set(repo.packageName, meta);
  }

  // 1. Per-package — an object keyed by package name (alphabetical, since
  // `sorted` is), each a ready-to-render monthly release count series.
  const sparkEntries = sorted.filter(
    (p) => p.published && metaByName.has(p.packageName),
  );
  // Monthly download history, back to each package's first publish. Costs a few
  // hundred requests on a cold cache (scoped names can't be bulked), but closed
  // windows are cached for a year, so normal runs refetch only the open one.
  console.error(
    c("2", `Fetching download history for ${sparkEntries.length} packages…`),
  );
  const { months: downloadMonths, errors: historyErrors } =
    await fetchDownloadHistory(
      sparkEntries.map((p) => ({ name: p.packageName, since: p.firstPublish })),
      { duration: cacheDuration },
    );
  const sparkPath = path.join(path.dirname(jsonPath), "report-sparklines.json");
  if (historyErrors.length) {
    const failed = new Set(historyErrors.map((e) => e.name));
    console.error(
      c("33", `Download history failed for ${failed.size} package(s); keeping previous history`),
    );
    // A failed window leaves months missing, so prefer the previous run's months
    // and only take fresh ones it doesn't have yet.
    let prevSpark = null;
    try {
      prevSpark = JSON.parse(await readFile(sparkPath, "utf8"));
    } catch {
      /* no prior sparklines — nothing to carry forward */
    }
    for (const name of failed) {
      const prev = prevSpark?.packages?.[name]?.monthlyDownloads;
      if (!prev?.start) continue;
      const [y, m] = prev.start.split("-").map(Number);
      const merged = new Map(downloadMonths.get(name) ?? []);
      prev.counts.forEach((n, i) => {
        const d = new Date(Date.UTC(y, m - 1 + i, 1));
        merged.set(d.toISOString().slice(0, 7), n);
      });
      downloadMonths.set(name, merged);
    }
  }
  // jsDelivr CDN hits — one request per package for full history (no windowing
  // needed), trimmed below to the same months as the npm series so the two
  // sparklines line up. Reported only; never fed into scoring.
  console.error(c("2", `Fetching CDN hits for ${sparkEntries.length} packages…`));
  const { months: cdnMonths, errors: cdnErrors } = await fetchCdnHistory(
    sparkEntries.map((p) => p.packageName),
    { duration: cacheDuration },
  );
  if (cdnErrors.length) {
    console.error(c("33", `CDN hits failed for ${cdnErrors.length} package(s)`));
  }

  // Last complete month — see denseMonthly.
  const lastCompleteYm = (() => {
    const d = new Date();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() - 1);
    return d.toISOString().slice(0, 7);
  })();

  // Earliest month the npm history covers — the CDN series is clipped to it so
  // both arrays share a start month and index alignment.
  const firstNpmYm = [...downloadMonths.values()]
    .flatMap((m) => [...m.keys()])
    .sort()[0];
  const clipped = (byMonth) => {
    if (!firstNpmYm) return new Map();
    return new Map([...byMonth].filter(([ym]) => ym >= firstNpmYm));
  };

  const sparkPackages = {};
  for (const p of sparkEntries) {
    const dates = metaByName.get(p.packageName).versionDates;
    sparkPackages[p.packageName] = {
      publishCount: dates.length,
      firstPublish: p.firstPublish,
      lastPublish: p.lastPublish,
      monthlyReleases: monthlyReleaseCounts(dates),
      monthlyDownloads: denseMonthly(
        downloadMonths.get(p.packageName) ?? new Map(),
        lastCompleteYm,
      ),
      monthlyCdnHits: denseMonthly(
        clipped(cdnMonths.get(p.packageName) ?? new Map()),
        lastCompleteYm,
      ),
    };
  }
  // No generatedAt in the sparkline files: they should only change (and be
  // committed) when the underlying release data does, not on every run's clock.
  if (!skipWrite) {
    await writeFile(
      sparkPath,
      JSON.stringify({ count: sparkEntries.length, packages: sparkPackages }, null, 2) + "\n",
    );
  }

  // 2. Aggregate — a single combined timeline: total releases per month across
  // every published package.
  const allDates = sparkEntries
    .flatMap((p) => metaByName.get(p.packageName).versionDates)
    .sort();
  const allDownloadMonths = new Map();
  for (const p of sparkEntries) {
    for (const [ym, n] of downloadMonths.get(p.packageName) ?? []) {
      allDownloadMonths.set(ym, (allDownloadMonths.get(ym) ?? 0) + n);
    }
  }
  const allCdnMonths = new Map();
  for (const p of sparkEntries) {
    for (const [ym, n] of clipped(cdnMonths.get(p.packageName) ?? new Map())) {
      allCdnMonths.set(ym, (allCdnMonths.get(ym) ?? 0) + n);
    }
  }
  const aggregatePath = path.join(
    path.dirname(jsonPath),
    "report-sparkline-aggregate.json",
  );

  // Open vulnerabilities, issues and PRs across active (not archived, not
  // deprecated) packages. None of these have history, so each run snapshots the
  // current month and the previous file carries the earlier months forward.
  let prevAggregate = null;
  try {
    prevAggregate = JSON.parse(await readFile(aggregatePath, "utf8"));
  } catch {
    /* no prior aggregate — each series starts this month */
  }
  const currentYm = generatedAt.slice(0, 7);
  const active = sorted.filter((p) => !p.isArchived && !p.npmDeprecated);
  // Issues and PRs are repo-level, so workspace packages would double count.
  const activeRepos = [...new Map(active.map((p) => [p.url, p])).values()];
  const snapshotMonthly = (key, projects, field) => {
    const byMonth = new Map();
    const prev = prevAggregate?.[key];
    if (prev?.start) {
      const [y, m] = prev.start.split("-").map(Number);
      prev.counts.forEach((n, i) => {
        const d = new Date(Date.UTC(y, m - 1 + i, 1));
        byMonth.set(d.toISOString().slice(0, 7), n);
      });
    }
    byMonth.set(
      currentYm,
      projects.reduce((sum, p) => sum + (p[field] || 0), 0),
    );
    const series = denseMonthly(byMonth, currentYm);

    // Ties go to the most recent month, so a long flat run reports when it last held.
    const monthOf = (value) => {
      const i = series.counts.lastIndexOf(value);
      if (i < 0) return undefined;
      const [y, m] = series.start.split("-").map(Number);
      return new Date(Date.UTC(y, m - 1 + i, 1)).toISOString().slice(0, 7);
    };

    // Each run overwrites the current month, so the lowest and highest counts ever seen are kept separately.
    const low = Math.min(prev?.low ?? Infinity, ...series.counts);
    const high = Math.max(prev?.high ?? -Infinity, ...series.counts);
    return {
      ...series,
      low,
      lowMonth: monthOf(low) ?? prev?.lowMonth,
      high,
      highMonth: monthOf(high) ?? prev?.highMonth,
    };
  };

  const aggregate = {
    packages: sparkEntries.length,
    publishCount: allDates.length,
    monthlyReleases: monthlyReleaseCounts(allDates),
    monthlyDownloads: denseMonthly(allDownloadMonths, lastCompleteYm),
    monthlyCdnHits: denseMonthly(allCdnMonths, lastCompleteYm),
    monthlyOpenVulnerabilities: snapshotMonthly(
      "monthlyOpenVulnerabilities",
      active,
      "openVulnerabilities",
    ),
    monthlyOpenIssues: snapshotMonthly("monthlyOpenIssues", activeRepos, "openIssues"),
    monthlyOpenPRs: snapshotMonthly("monthlyOpenPRs", activeRepos, "openPRs"),
  };
  if (!skipWrite) {
    await writeFile(aggregatePath, JSON.stringify(aggregate, null, 2) + "\n");
  }
  const parts = [
    tally.published && `${tally.published} published`,
    tally.unpublished && `${tally.unpublished} not on npm`,
    tally["not-source"] &&
      `${tally["not-source"]} package.json copies (not the npm source)`,
    tally["no-package"] && `${tally["no-package"]} without package.json`,
    tally["downloads-error"] &&
      c("33", `${tally["downloads-error"]} missing downloads`),
    tally.error && c("31", `${tally.error} lookup errors`),
  ].filter(Boolean);
  const scope = publishedOnly
    ? `showing ${reported.length} published of ${projects.length} discovered`
    : `${projects.length} projects`;
  console.error(c("2", `\n${scope} (${parts.join(", ")})`));

  // Cumulative Health Rating headline.
  const healthColor =
    healthRating >= 70 ? "32" : healthRating >= 40 ? "33" : "31";
  console.error(
    c("1", "\nHealth Rating: ") +
      c(healthColor, `${healthRating.toFixed(1)} / 100`) +
      c("2", ` — average health of ${sorted.length} packages (higher is better)`),
  );

  // List the shortnames of every discovered repo left out of the report, grouped
  // by why, so exclusions are auditable (spot a repo that shouldn't be missing).
  const excluded = projects.filter((p) => !reported.includes(p));
  if (excluded.length) {
    const reasonLabels = {
      unpublished: "not on npm",
      "not-source": "package.json copy (not the npm source)",
      "not-owned": "npm package owned by someone else",
      "no-package": "no package.json",
      error: "npm lookup error",
    };
    const maintainersByRepo = new Map(
      withMeta.map((x) => [x.repo.nameWithOwner, x.meta?.maintainers ?? []]),
    );
    const byReason = new Map();
    for (const p of excluded) {
      // Workspace members share their parent's repo name, so include the path to
      // keep them distinguishable instead of rendering as duplicate lines.
      let label = p.workspacePath
        ? `${p.nameWithOwner}/${p.workspacePath}`
        : p.nameWithOwner;
      if (p.npmStatus === "not-source") {
        label += `  →  npm source: ${p.sourceRepo}`;
      } else if (p.npmStatus === "not-owned") {
        const who = maintainersByRepo.get(p.nameWithOwner)?.join(", ") || "?";
        label += `  →  ${p.packageName} maintained by: ${who}`;
      }
      if (!byReason.has(p.npmStatus)) byReason.set(p.npmStatus, []);
      byReason.get(p.npmStatus).push(label);
    }
    console.error(c("2", "\nExcluded from report:"));
    for (const [reason, names] of byReason) {
      console.error(
        c("2", `  ${reasonLabels[reason] || reason} (${names.length}):`),
      );
      for (const n of names.sort()) console.error(c("2", `    ${n}`));
    }
  }

  const failed = projects.filter(
    (p) => p.npmStatus === "error" || p.npmStatus === "downloads-error",
  );
  if (failed.length) {
    console.error(c("33", "npm lookups that errored (re-run to retry these):"));
    for (const p of failed) {
      console.error(c("2", `  ${p.packageName}: ${p.npmError}`));
    }
  }
  if (skipWrite) {
    console.error(
      c("33", `\nDry run — nothing written (${reported.length} projects, ${sparkEntries.length} release timelines).`),
    );
  } else {
    console.error(c("2", `Wrote ${reported.length} projects to ${jsonPath}`));
    console.error(
      c("2", `Wrote ${sparkEntries.length} release timelines to ${sparkPath}`),
    );
    console.error(c("2", `Wrote aggregate release timeline to ${aggregatePath}`));
  }
}

main().catch((err) => {
  console.error(`\n\x1b[31mError:\x1b[0m ${err.message}`);
  process.exit(1);
});
