import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { cachedJSON, cachedValue } from "./fetch.js";

const execFileAsync = promisify(execFile);

const NPM_TIMEOUT_MS = 120_000;
const OSV_BATCH = "https://api.osv.dev/v1/querybatch";
const OSV_MAX_QUERIES = 1000; // OSV's documented cap per batch request

const chunk = (arr, n) =>
  Array.from({ length: Math.ceil(arr.length / n) }, (_, i) =>
    arr.slice(i * n, i * n + n),
  );

/**
 * The dependencies a fresh `npm install` of a published version resolves today,
 * as distinct { name, version } pairs without devDependencies or peerDependencies.
 */
export async function resolvedDependencies(name, version, duration) {
  return cachedValue(`npm-tree:${name}@${version}`, () => npmTree(name, version), {
    duration,
  });
}

async function npmTree(name, version) {
  // npm writes lockfile paths relative to the real path, and macOS symlinks its temp folder.
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), "npm-tree-"));
  try {
    await writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({ dependencies: { [name]: version } }),
    );
    await execFileAsync(
      "npm",
      [
        "install",
        "--package-lock-only",
        "--ignore-scripts",
        "--legacy-peer-deps", // leaves out peers, which belong to the consumer
        "--no-audit",
        "--no-fund",
      ],
      { cwd: dir, timeout: NPM_TIMEOUT_MS },
    );
    const lock = JSON.parse(await readFile(path.join(dir, "package-lock.json"), "utf8"));
    const deps = new Map();
    for (const [location, entry] of Object.entries(lock.packages)) {
      if (location === "" || location === `node_modules/${name}`) continue;
      // `entry.name` is only set for aliased installs.
      const depName = entry.name ?? location.split("node_modules/").at(-1);
      deps.set(`${depName}@${entry.version}`, { name: depName, version: entry.version });
    }
    return [...deps.values()];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Look up known vulnerabilities for many (name, version) pairs in as few OSV
 * batch requests as possible. Returns a Map of "name@version" -> advisory count.
 */
export async function osvVulnerabilityCounts(pairs, duration) {
  const counts = new Map();
  for (const group of chunk(pairs, OSV_MAX_QUERIES)) {
    const queries = group.map((p) => ({
      package: { name: p.name, ecosystem: "npm" },
      version: p.version,
    }));
    const data = await cachedJSON(OSV_BATCH, {
      duration,
      fetchOptions: {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ queries }),
      },
    });
    (data?.results ?? []).forEach((res, i) => {
      const p = group[i];
      counts.set(`${p.name}@${p.version}`, (res?.vulns ?? []).length);
    });
  }
  return counts;
}

/**
 * Audit published packages for known-vulnerable dependencies — an `npm audit`
 * equivalent that needs no authentication.
 *
 * For each { name, version } it resolves the published dependency tree
 * (npm) and counts advisories against those exact versions (OSV.dev).
 * Dependency versions are deduped across all packages so OSV is queried once for
 * the whole set rather than per package.
 *
 * Returns a Map of "name@version" -> { vulnerabilities, transitiveDependencies },
 * both `null` when the tree couldn't be resolved (unknown rather than "zero").
 */
export async function auditPackages(packages, { duration, concurrency = 8 } = {}) {
  // 1. Resolve each package's dependency tree (concurrent, cached).
  const key = (p) => `${p.name}@${p.version}`;
  const trees = new Map(); // "name@version" -> [{name,version}] | null
  let next = 0;
  async function worker() {
    while (next < packages.length) {
      const pkg = packages[next++];
      try {
        trees.set(
          key(pkg),
          await resolvedDependencies(pkg.name, pkg.version, duration),
        );
      } catch (err) {
        console.warn(`Could not resolve dependencies for ${key(pkg)}: ${err.message}`);
        trees.set(key(pkg), null); // lookup failed — unknown, not zero
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, packages.length) }, worker),
  );

  // 2. One OSV pass over every distinct dependency version in all trees.
  const unique = new Map();
  for (const deps of trees.values()) {
    for (const d of deps ?? []) unique.set(key(d), d);
  }
  const unknown = { vulnerabilities: null, transitiveDependencies: null };
  let vulnByDep = new Map();
  try {
    vulnByDep = await osvVulnerabilityCounts([...unique.values()], duration);
  } catch {
    return new Map(packages.map((p) => [key(p), unknown])); // OSV down
  }

  // 3. Total advisories across each package's tree, plus the tree's size.
  const results = new Map();
  for (const pkg of packages) {
    const deps = trees.get(key(pkg));
    if (deps == null) {
      results.set(key(pkg), unknown);
      continue;
    }
    let total = 0;
    for (const d of deps) total += vulnByDep.get(key(d)) ?? 0;
    results.set(key(pkg), {
      vulnerabilities: total,
      transitiveDependencies: deps.length,
    });
  }
  return results;
}
