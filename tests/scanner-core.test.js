import test from "node:test";
import assert from "node:assert/strict";
import { compareRecords, parseLockfile, severity, toSarif, toStoredFinding } from "../scanner-core.js";

test("reads exact versions from npm lockfile v3 and deduplicates repeated package versions", () => {
  const lock = {
    packages: {
      "": { name: "sample-app", version: "1.0.0" },
      "node_modules/left-pad": { version: "1.3.0" },
      "node_modules/@scope/parser": { version: "2.1.0" },
      "node_modules/tool/node_modules/left-pad": { version: "1.3.0" },
      "node_modules/local-package": { version: "file:../local-package" }
    }
  };
  const result = parseLockfile("package-lock.json", JSON.stringify(lock));
  assert.deepEqual(result.packages, [
    { name: "left-pad", version: "1.3.0", ecosystem: "npm", direct: null, scope: "unknown" },
    { name: "@scope/parser", version: "2.1.0", ecosystem: "npm", direct: null, scope: "unknown" }
  ]);
  assert.equal(result.skipped, 1);
});

test("reads nested dependencies from npm lockfile v1", () => {
  const lock = { dependencies: { cors: { version: "2.8.5", dependencies: { ms: { version: "2.1.3" } } } } };
  const result = parseLockfile("package-lock.json", JSON.stringify(lock));
  assert.equal(result.packages.length, 2);
  assert.deepEqual(result.packages.map((item) => item.name), ["cors", "ms"]);
});

test("reads pinned Python requirements and counts unpinned entries", () => {
  const result = parseLockfile("requirements.txt", "# runtime deps\nRequests==2.31.0\nmy_package[extra]==1.2.3; python_version >= '3.10'\nWildcard==1.2.*\nFlask>=3\n-r base.txt\n");
  assert.deepEqual(result.packages, [
    { name: "requests", version: "2.31.0", ecosystem: "PyPI", direct: true, scope: "production" },
    { name: "my-package", version: "1.2.3", ecosystem: "PyPI", direct: true, scope: "production" }
  ]);
  assert.equal(result.skipped, 2);
});

test("uses npm manifest metadata to distinguish direct and transitive dependencies", () => {
  const result = parseLockfile("package-lock.json", JSON.stringify({
    packages: {
      "": { dependencies: { alpha: "^1" }, devDependencies: { testkit: "^2" } },
      "node_modules/alpha": { version: "1.2.0" },
      "node_modules/testkit": { version: "2.0.0", dev: true },
      "node_modules/child": { version: "3.0.0", dev: true }
    }
  }));
  assert.deepEqual(result.packages.map(({ name, direct, scope }) => ({ name, direct, scope })), [
    { name: "alpha", direct: true, scope: "production" },
    { name: "testkit", direct: true, scope: "development" },
    { name: "child", direct: false, scope: "development" }
  ]);
});

test("parses pnpm, Yarn, Poetry and uv lockfile formats", () => {
  const pnpm = parseLockfile("pnpm-lock.yaml", `lockfileVersion: '9.0'\npackages:\n  is-number@7.0.0:\n    resolution: {integrity: abc}\n`);
  const yarn = parseLockfile("yarn.lock", `left-pad@^1.3.0:\n  version "1.3.0"\n  resolution "left-pad@npm:1.3.0"\n`);
  const poetry = parseLockfile("poetry.lock", `[[package]]\nname = "requests"\nversion = "2.31.0"\n`);
  const uv = parseLockfile("uv.lock", `[[package]]\nname = "httpx"\nversion = "0.27.0"\nsource = { registry = "https://pypi.org/simple" }\n`);
  assert.equal(pnpm.packages[0].name, "is-number");
  assert.equal(yarn.packages[0].version, "1.3.0");
  assert.equal(poetry.packages[0].ecosystem, "PyPI");
  assert.equal(uv.packages[0].name, "httpx");
});

test("rejects JSON that is not a package lockfile", () => {
  const result = parseLockfile("package-lock.json", "{\"name\":\"x\"}");
  assert.equal(result.packages.length, 0);
  assert.match(result.message, /npm package-lock/);
});

test("normalizes OSV severity and extracts fixed versions for the report", () => {
  const item = toStoredFinding({
    pkg: { name: "sample", version: "1.0.0", ecosystem: "npm" },
    id: "GHSA-test-1234",
    detail: {
      summary: "Example advisory summary",
      database_specific: { severity: "HIGH" },
      affected: [{ ranges: [{ events: [{ introduced: "0" }, { fixed: "1.2.0" }] }] }]
    }
  });
  assert.equal(item.severity.toLowerCase(), "high");
  assert.deepEqual(item.fixedVersions, ["1.2.0"]);
  assert.equal(severity({}), "Unrated");
});

test("exports valid SARIF with advisory links and dependency context", () => {
  const report = toSarif([{ id: "GHSA-test-1234", packageName: "sample", version: "1.0.0", ecosystem: "npm", severity: "High", summary: "Example issue", cvssScore: 8.1 }], "package-lock.json");
  assert.equal(report.version, "2.1.0");
  assert.equal(report.runs[0].results[0].level, "error");
  assert.equal(report.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, "package-lock.json");
  assert.equal(report.runs[0].tool.driver.rules[0].helpUri, "https://osv.dev/vulnerability/GHSA-test-1234");
});

test("compares scans by package and advisory to identify new and resolved risks", () => {
  const prior = { findings: [
    { ecosystem: "npm", packageName: "alpha", version: "1.0.0", id: "GHSA-old" },
    { ecosystem: "npm", packageName: "beta", version: "2.0.0", id: "GHSA-fixed" }
  ] };
  const current = { findings: [
    { ecosystem: "npm", packageName: "alpha", version: "1.0.0", id: "GHSA-old" },
    { ecosystem: "npm", packageName: "gamma", version: "3.0.0", id: "GHSA-new" }
  ] };
  const change = compareRecords(current, prior);
  assert.equal(change.isFirst, false);
  assert.deepEqual(change.added.map((item) => item.id), ["GHSA-new"]);
  assert.deepEqual(change.resolved.map((item) => item.id), ["GHSA-fixed"]);
  assert.equal(compareRecords(current, null).isFirst, true);
});
