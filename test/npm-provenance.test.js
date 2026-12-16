import { test } from "node:test";
import assert from "node:assert/strict";

import { setDryRun } from "../lib/fetch.js";
import { registryMetrics } from "../lib/npm.js";

const attested = {
  attestations: { provenance: { predicateType: "https://slsa.dev/provenance/v1" } },
};

async function metricsFor(t, latest, dists) {
  setDryRun(true);
  const list = Object.keys(dists);
  const doc = {
    "dist-tags": { latest },
    versions: Object.fromEntries(list.map((v) => [v, { version: v, dist: dists[v] }])),
    time: Object.fromEntries(list.map((v, i) => [v, `2026-01-0${i + 1}T00:00:00Z`])),
  };
  t.mock.method(globalThis, "fetch", async () => Response.json(doc));
  // Unique name so nothing collides with the disk cache.
  return registryMetrics(`zz-test-${process.pid}-${Date.now()}-${Math.random()}`, "1h");
}

test("stable and prerelease provenance are independent", async (t) => {
  const a = await metricsFor(t, "1.0.0", { "1.0.0": {}, "2.0.0-beta.1": attested });
  assert.equal(a.stableProvenance, false);
  assert.equal(a.prereleaseProvenance, true);

  t.mock.restoreAll();
  const b = await metricsFor(t, "1.0.0", { "1.0.0": attested, "2.0.0-beta.1": {} });
  assert.equal(b.stableProvenance, true);
  assert.equal(b.prereleaseProvenance, false);
});

test("prerelease provenance is null without a prerelease ahead of `latest`", async (t) => {
  const m = await metricsFor(t, "1.0.0", { "1.0.0-beta.1": attested, "1.0.0": {} });
  assert.equal(m.stableProvenance, false);
  assert.equal(m.prereleaseProvenance, null);
});

test("attestations without provenance don't count", async (t) => {
  const m = await metricsFor(t, "1.0.0", { "1.0.0": { attestations: { url: "x" } } });
  assert.equal(m.stableProvenance, false);
});
