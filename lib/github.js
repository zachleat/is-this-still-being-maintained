import { execFileSync } from "node:child_process";
import { basename } from "node:path";

import { cachedJSON } from "./fetch.js";

const GRAPHQL_ENDPOINT = "https://api.github.com/graphql";

// Resolve a GitHub token: env vars first (works in CI), then the `gh` CLI.
let cachedToken;
function getToken() {
  if (cachedToken !== undefined) return cachedToken;

  const fromEnv = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (fromEnv) return (cachedToken = fromEnv);

  try {
    cachedToken = execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    cachedToken = "";
  }

  if (!cachedToken) {
    throw new Error(
      "No GitHub token found. Either run `gh auth login`, or set GITHUB_TOKEN / GH_TOKEN.",
    );
  }
  return cachedToken;
}

async function graphql(query, variables, duration) {
  // Cached via eleventy-fetch. The cache key includes the POST body, so each
  // distinct query/variables pair (owner + pagination cursor) caches separately.
  const body = await cachedJSON(GRAPHQL_ENDPOINT, {
    duration,
    fetchOptions: {
      method: "POST",
      headers: {
        Authorization: `Bearer ${getToken()}`,
        "Content-Type": "application/json",
        "User-Agent": "is-this-still-being-maintained",
      },
      body: JSON.stringify({ query, variables }),
    },
  });

  if (body.errors?.length) {
    throw new Error(
      `GitHub GraphQL errors: ${body.errors.map((e) => e.message).join("; ")}`,
    );
  }
  return body.data;
}

// Pages of 100 hit GitHub's ~10s GraphQL timeout, which returns an empty body and triggers a stale cache fallback.
const REPOS_QUERY = `
query($login: String!, $cursor: String) {
  repositoryOwner(login: $login) {
    __typename
    repositories(
      first: 50
      after: $cursor
      ownerAffiliations: OWNER
      orderBy: { field: PUSHED_AT, direction: DESC }
    ) {
      pageInfo { hasNextPage endCursor }
      nodes {
        name
        nameWithOwner
        url
        description
        homepageUrl
        isArchived
        isFork
        isPrivate
        isDisabled
        isTemplate
        createdAt
        pushedAt
        stargazerCount
        openIssues: issues(states: OPEN) { totalCount }
        openBugIssues: issues(states: OPEN, filterBy: { type: "Bug" }) { totalCount }
        openFeatureIssues: issues(states: OPEN, filterBy: { type: "Feature" }) { totalCount }
        openEnhancementIssues: issues(states: OPEN, filterBy: { type: "Enhancement" }) { totalCount }
        openTaskIssues: issues(states: OPEN, filterBy: { type: "Task" }) { totalCount }
        closedIssues: issues(states: CLOSED) { totalCount }
        openPRs: pullRequests(states: OPEN) { totalCount }
        mergedPRs: pullRequests(states: MERGED) { totalCount }
        closedPRs: pullRequests(states: CLOSED) { totalCount }
        packageJson: object(expression: "HEAD:package.json") {
          ... on Blob { text }
        }
      }
    }
  }
}`;

// Walk every public, non-fork repo for one user or org.
async function reposForOwner(login, duration) {
  const repos = [];
  let cursor = null;

  do {
    const data = await graphql(REPOS_QUERY, { login, cursor }, duration);
    const owner = data.repositoryOwner;
    if (!owner) {
      throw new Error(`GitHub owner not found: "${login}"`);
    }
    const page = owner.repositories;
    repos.push(...page.nodes);
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);

  return repos;
}

const chunk = (arr, n) =>
  Array.from({ length: Math.ceil(arr.length / n) }, (_, i) =>
    arr.slice(i * n, i * n + n),
  );

// Immediate entries under a directory in a repo (used to resolve `packages/*`).
async function listDirEntries(owner, name, path, duration) {
  const data = await graphql(
    `query($owner:String!,$name:String!,$expr:String!){
      repository(owner:$owner,name:$name){
        object(expression:$expr){ ... on Tree { entries { name type } } }
      }
    }`,
    { owner, name, expr: `HEAD:${path}` },
    duration,
  );
  return data.repository?.object?.entries ?? [];
}

// Build one GraphQL query with an aliased `repository{ object }` block per request.
function crossRepoQuery(group, blobField) {
  const parts = group.map((req, i) => {
    const [owner, name] = req.repo.split("/");
    return `r${i}: repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){ object(expression:${JSON.stringify(`HEAD:${req.path}`)}){ ... on Blob { ${blobField} } } }`;
  });
  return `query{ ${parts.join("\n")} }`;
}

/**
 * Fetch one file from each of many repos, batched into few GraphQL requests.
 * `requests` is a list of { key, repo: "owner/name", path }; returns a Map of
 * key -> file text (missing/oversized files are simply absent).
 *
 * Blob text is fetched in byte-budgeted batches: GitHub silently returns null
 * for some blobs when a single response gets too large, so we first probe each
 * file's byteSize (cheap, large batches) and then pack text requests so no query
 * exceeds `budget` bytes. This keeps results deterministic regardless of how
 * repos happen to group together.
 */
export async function fetchFilesAcrossRepos(
  requests,
  { duration, budget = 500_000, maxFileBytes = 1_000_000 } = {},
) {
  // Pass 1: probe byteSize (tiny responses, safe to batch large). Absent = no file.
  const sizes = new Map();
  for (const group of chunk(requests, 100)) {
    const data = await graphql(crossRepoQuery(group, "byteSize"), {}, duration);
    group.forEach((req, i) => {
      const size = data[`r${i}`]?.object?.byteSize;
      if (size != null) sizes.set(req.key, size);
    });
  }

  // Pass 2: fetch text, packing so each query stays under `budget` total bytes.
  // A file larger than the budget gets its own query; skip absurdly large ones.
  const batches = [];
  let cur = [];
  let curBytes = 0;
  for (const req of requests) {
    const size = sizes.get(req.key);
    if (size == null || size > maxFileBytes) continue;
    if (cur.length && curBytes + size > budget) {
      batches.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(req);
    curBytes += size;
  }
  if (cur.length) batches.push(cur);

  const texts = new Map();
  for (const group of batches) {
    const data = await graphql(crossRepoQuery(group, "text"), {}, duration);
    group.forEach((req, i) => {
      const text = data[`r${i}`]?.object?.text;
      if (text != null) texts.set(req.key, text);
    });
  }
  return texts;
}

/**
 * Find the GitHub release for each package version, batched into few GraphQL requests.
 * `requests` is a list of { key, repo: "owner/name", packageName, version, workspacePath }; returns a
 * Map of key -> release URL (no matching non-draft release = absent).
 */
export async function fetchReleaseUrls(requests, { duration } = {}) {
  const tagsFor = ({ packageName, version, workspacePath }) => {
    const tags = [
      `v${version}`,
      version,
      `${packageName}@${version}`,
      `${packageName}@v${version}`,
    ];
    // Monorepos may tag by workspace folder, e.g. 11ty/eleventy-utils `utils@3.0.1`.
    if (workspacePath) {
      const folder = basename(workspacePath);
      tags.push(`${folder}@${version}`, `${folder}@v${version}`);
    }
    return [...new Set(tags)];
  };
  const urls = new Map();
  for (const group of chunk(requests, 50)) {
    const parts = group.map((req, i) => {
      const [owner, name] = req.repo.split("/");
      const releases = tagsFor(req)
        .map((tag, j) => `t${j}: release(tagName:${JSON.stringify(tag)}){ url isDraft }`)
        .join(" ");
      return `r${i}: repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){ ${releases} }`;
    });
    const data = await graphql(`query{ ${parts.join("\n")} }`, {}, duration);
    group.forEach((req, i) => {
      const repo = data[`r${i}`];
      const match = tagsFor(req)
        .map((_, j) => repo?.[`t${j}`])
        .find((r) => r && !r.isDraft);
      if (match) urls.set(req.key, match.url);
    });
  }
  return urls;
}

// Fetch many files' text in batched GraphQL requests (~80 aliased blobs each).
async function fetchFileTexts(owner, name, paths, duration) {
  const texts = new Map();
  for (const group of chunk(paths, 80)) {
    const aliases = group
      .map(
        (p, i) =>
          `f${i}: object(expression:${JSON.stringify(`HEAD:${p}`)}){ ... on Blob { text } }`,
      )
      .join("\n");
    const query = `query{ repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){ ${aliases} } }`;
    const repoData = (await graphql(query, {}, duration)).repository || {};
    group.forEach((p, i) => {
      const text = repoData[`f${i}`]?.text;
      if (text != null) texts.set(p, text);
    });
  }
  return texts;
}

function workspaceGlobs(pkg) {
  const ws = pkg?.workspaces;
  if (Array.isArray(ws)) return ws;
  if (Array.isArray(ws?.packages)) return ws.packages;
  return [];
}

/**
 * Pull the `packages:` globs out of a pnpm-workspace.yaml. pnpm monorepos (e.g.
 * sveltejs/svelte) declare workspaces here instead of in package.json, so
 * without this their members would be invisible. Only this one key is needed, so
 * we scan lines rather than take on a YAML dependency. Negated globs are skipped.
 */
function pnpmWorkspaceGlobs(yaml) {
  if (!yaml) return [];
  const globs = [];
  let inPackages = false;
  for (const line of yaml.split(/\r?\n/)) {
    if (/^packages:\s*(#.*)?$/.test(line)) {
      inPackages = true;
      continue;
    }
    if (!inPackages) continue;
    const item = line.match(/^\s+-\s*(.+?)\s*$/);
    if (item) {
      const glob = item[1].replace(/^['"]|['"]$/g, "").replace(/\s+#.*$/, "");
      if (glob && !glob.startsWith("!")) globs.push(glob);
      continue;
    }
    if (!line.trim() || /^\s*#/.test(line)) continue; // blank/comment inside block
    break; // next top-level key ends the list
  }
  return globs;
}

// Resolve workspace globs to concrete directory paths. Supports exact paths and
// a single trailing "/*" (the common npm-workspaces shapes); skips deeper globs.
async function resolveWorkspaceDirs(owner, name, globs, duration) {
  const dirs = [];
  for (const glob of globs) {
    if (!glob.includes("*")) {
      dirs.push(glob.replace(/\/+$/, ""));
      continue;
    }
    const parent = glob.slice(0, glob.indexOf("*")).replace(/\/+$/, "");
    if (parent.includes("*")) continue; // nested/complex glob — skip
    const entries = await listDirEntries(owner, name, parent, duration);
    for (const e of entries) {
      if (e.type === "tree") dirs.push(`${parent}/${e.name}`);
    }
  }
  return dirs;
}

// Repos pinned to a profile (max 6 per user/org). Pins can point at repos the
// profile doesn't own — e.g. a user pinning an org's repo — so callers collect
// pins from every configured login into one set.
const PINNED_QUERY = `
query($login: String!) {
  repositoryOwner(login: $login) {
    ... on User {
      pinnedItems(first: 6, types: REPOSITORY) { nodes { ... on Repository { nameWithOwner } } }
    }
    ... on Organization {
      pinnedItems(first: 6, types: REPOSITORY) { nodes { ... on Repository { nameWithOwner } } }
    }
  }
}`;

async function pinnedForOwner(login, duration) {
  try {
    const data = await graphql(PINNED_QUERY, { login }, duration);
    return (data.repositoryOwner?.pinnedItems?.nodes ?? [])
      .map((n) => n?.nameWithOwner)
      .filter(Boolean);
  } catch {
    return []; // pins are cosmetic — never fail a run over them
  }
}

function normalizeRepo(repo) {
  let pkg = null;
  if (repo.packageJson?.text) {
    try {
      pkg = JSON.parse(repo.packageJson.text);
    } catch {
      pkg = null; // malformed package.json — treat as none
    }
  }
  return {
    nameWithOwner: repo.nameWithOwner,
    url: repo.url,
    description: repo.description || null,
    homepageUrl: repo.homepageUrl || null,
    isArchived: repo.isArchived,
    isFork: repo.isFork,
    isPrivate: repo.isPrivate,
    isDisabled: repo.isDisabled,
    isTemplate: repo.isTemplate,
    isPinned: false, // filled in by discoverRepos
    repoCreatedAt: repo.createdAt,
    pushedAt: repo.pushedAt,
    stars: repo.stargazerCount,
    openIssues: repo.openIssues.totalCount,
    // GitHub's three stock issue types. Only Feature changes the score: those
    // open issues don't count against neglect.
    openBugIssues: repo.openBugIssues.totalCount,
    // Some orgs (11ty) name the Feature type "Enhancement".
    openFeatureIssues: repo.openFeatureIssues.totalCount + repo.openEnhancementIssues.totalCount,
    openTaskIssues: repo.openTaskIssues.totalCount,
    closedIssues: repo.closedIssues.totalCount,
    openPRs: repo.openPRs.totalCount,
    mergedPRs: repo.mergedPRs.totalCount,
    closedPRs: repo.closedPRs.totalCount,
    packageName: pkg?.name ?? null,
    isPrivatePackage: Boolean(pkg?.private),
    workspacePath: null,
    packageJson: pkg,
  };
}

/**
 * Expand a workspace monorepo into one entry per published workspace member.
 * Each member inherits the parent repo's GitHub metrics (stars/issues/PRs are
 * repo-level and can't be split per package) but carries its own package.json.
 */
async function expandWorkspaces(repo, globs, duration) {
  if (!globs.length) return [];
  // Members inherit the parent's flags, so if the parent would be filtered
  // structurally (fork/archived/private/disabled), skip the extra fetches.
  if (repo.isFork || repo.isPrivate || repo.isDisabled) return [];

  const [owner, name] = repo.nameWithOwner.split("/");
  const dirs = await resolveWorkspaceDirs(owner, name, globs, duration);
  const texts = await fetchFileTexts(
    owner,
    name,
    dirs.map((d) => `${d}/package.json`),
    duration,
  );

  const members = [];
  for (const [filePath, text] of texts) {
    let pkg;
    try {
      pkg = JSON.parse(text);
    } catch {
      continue;
    }
    if (!pkg.name) continue; // unnamed workspace root/example — not a package
    members.push({
      ...repo,
      packageName: pkg.name,
      isPrivatePackage: Boolean(pkg.private),
      // `isTemplate` describes the REPO — a starter you generate new repos from.
      // A package that merely lives inside such a repo isn't itself a template,
      // so members never inherit the flag (unlike repo-level signals such as
      // stars, issues, and `isPinned`, which genuinely apply to everything in it).
      isTemplate: false,
      workspacePath: filePath.replace(/\/package\.json$/, ""),
      packageJson: pkg,
    });
  }
  return members;
}

/**
 * Discover candidate repos across the given users and orgs. Workspace monorepos
 * are expanded so each published workspace member becomes its own entry.
 * Returns normalized repo objects; filtering (archived/fork/private) is left to the caller.
 */
export async function discoverRepos(users = [], orgs = [], { duration } = {}) {
  const logins = [...users, ...orgs];
  const results = await Promise.all(
    logins.map((login) => reposForOwner(login, duration)),
  );

  const base = results.flat().map(normalizeRepo);

  // Mark repos pinned to any of the configured profiles.
  const pinned = new Set(
    (await Promise.all(logins.map((l) => pinnedForOwner(l, duration)))).flat(),
  );
  for (const repo of base) repo.isPinned = pinned.has(repo.nameWithOwner);

  // Workspaces come from package.json's `workspaces` field, or — for pnpm
  // monorepos — from pnpm-workspace.yaml. Probe that file for every repo that
  // didn't declare workspaces in package.json, batched into a few requests.
  const globsByRepo = new Map(
    base.map((r) => [r.nameWithOwner, workspaceGlobs(r.packageJson)]),
  );
  const needsProbe = base.filter(
    (r) =>
      !globsByRepo.get(r.nameWithOwner).length &&
      !r.isFork &&
      !r.isPrivate &&
      !r.isDisabled,
  );
  if (needsProbe.length) {
    const yamls = await fetchFilesAcrossRepos(
      needsProbe.map((r) => ({
        key: r.nameWithOwner,
        repo: r.nameWithOwner,
        path: "pnpm-workspace.yaml",
      })),
      { duration },
    );
    for (const [repoName, yaml] of yamls) {
      globsByRepo.set(repoName, pnpmWorkspaceGlobs(yaml));
    }
  }

  const members = (
    await Promise.all(
      base.map((repo) =>
        expandWorkspaces(repo, globsByRepo.get(repo.nameWithOwner), duration),
      ),
    )
  ).flat();
  return [...base, ...members];
}
