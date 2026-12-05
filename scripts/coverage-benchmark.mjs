#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseLockfile } from "../scanner-core.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const reportPath = path.join(root, "reports", "coverage-benchmark.md");
const MAX_LOCKFILE_BYTES = 5 * 1024 * 1024;
const MAX_VERSIONS_PER_REPOSITORY = 5000;
const samples = [
  { repo: "axios/axios", branch: "v1.x", file: "package-lock.json", label: "npm / package-lock" },
  { repo: "vitejs/vite", branch: "main", file: "pnpm-lock.yaml", label: "npm / pnpm" },
  { repo: "facebook/react", branch: "main", file: "yarn.lock", label: "npm / Yarn" },
  { repo: "python-poetry/poetry", branch: "main", file: "poetry.lock", label: "Python / Poetry" },
  { repo: "rust-lang/cargo", branch: "master", file: "Cargo.lock", label: "Rust / Cargo" },
  { repo: "gin-gonic/gin", branch: "master", file: "go.sum", label: "Go modules" },
  { repo: "mastodon/mastodon", branch: "main", file: "Gemfile.lock", label: "Ruby / Bundler" },
  { repo: "symfony/demo", branch: "main", file: "composer.lock", label: "PHP / Composer" },
  { repo: "SonarSource/sonarlint-intellij", branch: "master", file: "gradle.lockfile", label: "Java / Gradle" },
  { repo: "phoenixframework/phoenix", branch: "main", file: "mix.lock", label: "Elixir / Mix" },
  { repo: "CCExtractor/taskwarrior-flutter", branch: "main", file: "pubspec.lock", label: "Dart / Pub" },
  { repo: "Mongo2Go/Mongo2Go", branch: "main", file: "src/Mongo2Go/packages.lock.json", label: ".NET / NuGet" },
  { repo: "pointfreeco/swift-composable-architecture", branch: "main", file: "Package.resolved", label: "Swift / SwiftPM" }
];

const rows = [];
for (const sample of samples) {
  const row = { ...sample, status: "failed", path: sample.file, packages: 0, checked: 0, advisories: 0, skipped: 0, skippedReasons: {}, note: "" };
  rows.push(row);
  try {
    const contentResponse = await fetch(`https://raw.githubusercontent.com/${sample.repo}/${encodeURIComponent(sample.branch)}/${sample.file.split("/").map(encodeURIComponent).join("/")}`);
    if (!contentResponse.ok) throw new Error(`Public lockfile download returned HTTP ${contentResponse.status}`);
    const text = await contentResponse.text();
    if (new TextEncoder().encode(text).byteLength > MAX_LOCKFILE_BYTES) throw new Error("Downloaded lockfile exceeded the scanner's 5 MB per-file limit.");

    const result = parseLockfile(sample.file.split("/").at(-1), text);
    row.skipped = result.skipped || 0;
    row.skippedReasons = result.skippedReasons || {};
    if (result.message) throw new Error(result.message);
    if (!result.packages.length) throw new Error("Parser returned no exact package versions.");
    if (result.packages.length > MAX_VERSIONS_PER_REPOSITORY) throw new Error(`Parser returned ${result.packages.length} package versions, above the scanner's per-scan limit of ${MAX_VERSIONS_PER_REPOSITORY}.`);
    row.packages = result.packages.length;

    let advisoryCount = 0;
    for (let start = 0; start < result.packages.length; start += 100) {
      const batch = result.packages.slice(start, start + 100);
      const response = await fetch("https://api.osv.dev/v1/querybatch", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ queries: batch.map((pkg) => ({ package: { name: pkg.name, ecosystem: pkg.ecosystem }, version: pkg.version })) })
      });
      if (!response.ok) throw new Error(`OSV returned HTTP ${response.status}; versions in this batch were not counted as checked.`);
      const data = await response.json();
      row.checked += batch.length;
      advisoryCount += (data.results || []).reduce((total, item) => total + (item.vulns || []).length, 0);
    }
    row.advisories = advisoryCount;
    row.status = "checked";
    row.note = `${sample.branch} branch`;
  } catch (error) {
    row.note = error instanceof Error ? error.message : "Unknown scan error";
  }
}

const totals = rows.reduce((total, row) => {
  total.lockfiles += row.status === "checked" ? 1 : 0;
  total.packages += row.checked;
  total.advisories += row.advisories;
  if (row.status === "checked") {
    total.skipped += row.skipped;
    for (const [reason, count] of Object.entries(row.skippedReasons)) total.skipReasons[reason] = (total.skipReasons[reason] || 0) + count;
  }
  return total;
}, { lockfiles: 0, packages: 0, advisories: 0, skipped: 0, skipReasons: {} });

const generated = new Date();
const lines = [
  "# Dependency Watch public-repository coverage benchmark",
  "",
  `Generated: ${generated.toISOString()}`,
  "",
  "> This is an observed run over a small, curated set of public repositories. It documents these samples only; it is not a statistical estimate of all GitHub repositories or a guarantee of full repository coverage.",
  "",
  "## Summary",
  "",
  `- Public repositories sampled: ${rows.length}`,
  `- Lockfiles successfully parsed and checked against OSV: ${totals.lockfiles}`,
  `- Exact package versions checked against OSV: ${totals.packages}`,
  `- Advisory matches returned by OSV: ${totals.advisories}`,
  `- Lockfile entries skipped by parsers: ${totals.skipped}`,
  "",
  "## Sample results",
  "",
  "| Repository | Ecosystem / lockfile | Lockfile read | Exact versions checked | Entries skipped | OSV matches | Branch / reason |",
  "|---|---|---:|---:|---:|---:|---|"
];
for (const row of rows) {
  const repository = `[\`${row.repo}\`](https://github.com/${row.repo})`;
  const location = row.path ? `[\`${row.path}\`](https://github.com/${row.repo}/blob/${encodeURIComponent(row.branch || "HEAD")}/${row.path.split("/").map(encodeURIComponent).join("/")})` : "—";
  lines.push(`| ${repository} | ${md(row.label)} | ${location} | ${row.checked} | ${row.skipped} | ${row.advisories} | ${md(row.status === "checked" ? row.note : row.note)} |`);
}
lines.push("", "## What was skipped", "");
if (!totals.skipped) lines.push("No dependency entries were skipped by the parsers in the successfully checked samples.", "");
else {
  lines.push("Parser skip reasons across the successful samples:", "");
  for (const [reason, count] of Object.entries(totals.skipReasons).sort(([a], [b]) => a.localeCompare(b))) lines.push(`- **${count} — ${reasonText(reason)}**`);
  lines.push("");
}
const failures = rows.filter((row) => row.status !== "checked");
if (failures.length) {
  lines.push("### Samples not checked", "", "These files or repositories were not counted as checked:", "");
  for (const row of failures) lines.push(`- **${md(row.repo)}** (${md(row.label)}): ${md(row.note)}.`);
  lines.push("");
}
lines.push(
  "## Method and limits",
  "",
  "The benchmark reads the named public lockfile path and branch listed in its sample manifest, parses that file with the same `scanner-core.js` parser used by the app and CLI, and submits each parsed exact package version to OSV's public query-batch API. Counts include versions only after their OSV request succeeds. The configured branches can move; the report records the branch name and retrieval time. A failed download is listed as not checked.",
  "",
  "This measures parsing and version-check coverage for these selected files. It does not prove that every dependency source, optional platform package, generated file, or repository type is supported. Some lockfiles retain checksums for versions not selected by a build (notably `go.sum`). A clean OSV response means no matching record was returned at scan time, not that a package is free of vulnerabilities.",
  "",
  "OSV receives package names, ecosystems, and exact versions. The benchmark reads only public GitHub repository files and sends no private project data.",
  ""
);
await mkdir(path.dirname(reportPath), { recursive: true });
await writeFile(reportPath, lines.join("\n"), "utf8");
console.log(`Wrote ${path.relative(root, reportPath)} (${totals.lockfiles}/${rows.length} lockfiles; ${totals.packages} package versions checked; ${totals.skipped} entries skipped).`);

function md(value) { return String(value ?? "").replaceAll("|", "\\|").replaceAll("\n", " "); }
function reasonText(reason) {
  return ({
    non_exact_version: "not pinned to one exact release",
    missing_or_non_exact_version: "lock entry has no exact version",
    missing_package_name: "entry has no package name",
    unsupported_requirement_syntax: "dependency syntax is unsupported",
    unsupported_source: "source is not a supported registry"
  })[reason] || reason.replaceAll("_", " ");
}

