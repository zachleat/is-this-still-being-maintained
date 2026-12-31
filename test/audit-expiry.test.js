import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const AUDIT_URL = new URL("../lib/audit.js", import.meta.url).href;

// Stands in for npm: logs the call, then writes the lockfile from FAKE_LOCK or fails without one.
const FAKE_NPM = `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(process.env.FAKE_LOG, "call\\n");
if (!process.env.FAKE_LOCK) process.exit(1);
fs.writeFileSync("package-lock.json", process.env.FAKE_LOCK);
`;

// One report run at a shifted clock, with OSV mocked from FAKE_ADVISORIES.
const RUN = `
const realNow = Date.now;
Date.now = () => realNow() + Number(process.env.FAKE_MINUTES) * 60_000;
const advisories = JSON.parse(process.env.FAKE_ADVISORIES);
globalThis.fetch = async (url, { body }) => Response.json({
  results: JSON.parse(body).queries.map((q) => ({
    vulns: advisories[q.package.name + "@" + q.version],
  })),
});
const { auditPackages } = await import(${JSON.stringify(AUDIT_URL)});
const results = await auditPackages([{ name: "pkg", version: "1.0.0" }], { duration: "15m" });
console.log(JSON.stringify(results.get("pkg@1.0.0")));
`;

const lockWith = (packages) =>
  JSON.stringify({
    packages: {
      "": { dependencies: { pkg: "1.0.0" } },
      "node_modules/pkg": { version: "1.0.0" },
      ...packages,
    },
  });
const lockWithWs = (version) => lockWith({ "node_modules/ws": { version } });

// Each run is its own process, because eleventy-fetch also memoizes in memory.
async function setup(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "audit-expiry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  const log = path.join(dir, "npm.log");
  await mkdir(bin);
  await writeFile(log, "");
  // CommonJS regardless of any package.json above the temp folder.
  await writeFile(path.join(bin, "package.json"), `{"type":"commonjs"}`);
  await writeFile(path.join(bin, "npm"), FAKE_NPM);
  await chmod(path.join(bin, "npm"), 0o755);

  return {
    async run({ minutes = 0, lock = "", advisories = {} }) {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--input-type=module", "-e", RUN],
        {
          cwd: dir,
          env: {
            ...process.env,
            PATH: `${bin}${path.delimiter}${process.env.PATH}`,
            FAKE_LOG: log,
            FAKE_LOCK: lock,
            FAKE_MINUTES: String(minutes),
            FAKE_ADVISORIES: JSON.stringify(advisories),
          },
        },
      );
      return JSON.parse(stdout);
    },
    npmCalls: async () => (await readFile(log, "utf8")).split("\n").length - 1,
  };
}

const advisories = { "ws@8.23.2": [{ id: "GHSA-a" }, { id: "GHSA-b" }] };

test("a transitive fix clears the count once the tree expires", async (t) => {
  const { run, npmCalls } = await setup(t);
  const before = await run({ lock: lockWithWs("8.23.2"), advisories });
  assert.deepEqual(before, { vulnerabilities: 2, transitiveDependencies: 1 });

  const cached = await run({ minutes: 10, lock: lockWithWs("8.23.4"), advisories });
  assert.equal(cached.vulnerabilities, 2);
  assert.equal(await npmCalls(), 1);

  const expired = await run({ minutes: 20, lock: lockWithWs("8.23.4"), advisories });
  assert.equal(expired.vulnerabilities, 0);
  assert.equal(await npmCalls(), 2);
});

test("a new advisory against an unchanged tree appears after expiry", async (t) => {
  const { run } = await setup(t);
  const lock = lockWithWs("8.23.2");
  assert.equal((await run({ lock })).vulnerabilities, 0);
  assert.equal((await run({ minutes: 20, lock, advisories })).vulnerabilities, 2);
});

test("a failed npm install reports unknown instead of the expired tree", async (t) => {
  const { run } = await setup(t);
  await run({ lock: lockWithWs("8.23.2"), advisories });
  assert.deepEqual(await run({ minutes: 20, advisories }), {
    vulnerabilities: null,
    transitiveDependencies: null,
  });
});

test("counts distinct versions, without the package itself", async (t) => {
  const { run } = await setup(t);
  const lock = lockWith({
    "node_modules/ws": { version: "8.23.4" },
    "node_modules/a/node_modules/ws": { version: "8.23.2" },
    "node_modules/b/node_modules/ws": { version: "8.23.2" },
    "node_modules/alias": { name: "@scope/real", version: "1.0.0" },
  });
  assert.deepEqual(
    await run({ lock, advisories: { ...advisories, "@scope/real@1.0.0": [{ id: "GHSA-c" }] } }),
    { vulnerabilities: 3, transitiveDependencies: 3 },
  );
});
