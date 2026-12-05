#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseLockfile, severityRank, toStoredFinding, toSarif } from "../scanner-core.js";

const thresholds = { low: 1, moderate: 2, medium: 2, high: 3, critical: 4 };
const args = process.argv.slice(2);
const filePath = args.find((item) => !item.startsWith("--"));
const failIndex = args.indexOf("--fail-on");
const sarifIndex = args.indexOf("--sarif");
const threshold = failIndex >= 0 ? args[failIndex + 1]?.toLowerCase() : null;
const sarifPath = sarifIndex >= 0 ? args[sarifIndex + 1] : null;

if (!filePath || args.includes("--help") || args.includes("-h")) {
  console.log("Usage: npm run scan -- <lockfile> [--fail-on low|moderate|high|critical] [--sarif report.sarif]");
  console.log("Supported: npm, pnpm, Yarn, pinned requirements.txt, Poetry and uv lockfiles.");
  process.exit(args.includes("--help") || args.includes("-h") ? 0 : 2);
}
if (threshold && !(threshold in thresholds)) throw new Error("--fail-on must be low, moderate, high, or critical.");
if (sarifIndex >= 0 && !sarifPath) throw new Error("--sarif needs a report file path.");

try {
  const absolutePath = path.resolve(filePath);
  const parsed = parseLockfile(path.basename(absolutePath), await readFile(absolutePath, "utf8"));
  if (!parsed.packages.length) throw new Error(parsed.message || "No exact package versions were found in this lockfile.");
  if (parsed.packages.length > 1000) throw new Error(`This lockfile contains ${parsed.packages.length} packages; the CLI limit is 1,000.`);
  const matches = [];
  for (let start = 0; start < parsed.packages.length; start += 100) {
    const batch = parsed.packages.slice(start, start + 100);
    const response = await fetch("https://api.osv.dev/v1/querybatch", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ queries: batch.map((pkg) => ({ package: { name: pkg.name, ecosystem: pkg.ecosystem }, version: pkg.version })) })
    });
    if (!response.ok) throw new Error(`OSV query failed with HTTP ${response.status}; scan stopped without reporting a clean result.`);
    const data = await response.json();
    for (let index = 0; index < (data.results || []).length; index++) {
      for (const advisory of data.results[index].vulns || []) if (advisory.id) matches.push({ pkg: batch[index], id: advisory.id });
    }
    console.log(`Checked ${Math.min(start + batch.length, parsed.packages.length)} of ${parsed.packages.length} package versions`);
  }

  const ids = [...new Set(matches.map((item) => item.id))];
  const details = new Map();
  for (let start = 0; start < ids.length; start += 6) {
    const batch = ids.slice(start, start + 6);
    const responses = await Promise.all(batch.map(async (id) => {
      const response = await fetch(`https://api.osv.dev/v1/vulns/${encodeURIComponent(id)}`);
      if (!response.ok) throw new Error(`OSV advisory lookup failed for ${id} (HTTP ${response.status}).`);
      return [id, await response.json()];
    }));
    for (const [id, detail] of responses) details.set(id, detail);
  }
  const findings = matches.map((item) => toStoredFinding({ ...item, detail: details.get(item.id) }))
    .sort((a, b) => severityRank(details.get(b.id)) - severityRank(details.get(a.id)) || a.packageName.localeCompare(b.packageName));
  for (const finding of findings) console.log(`${finding.severity.toUpperCase().padEnd(8)} ${finding.packageName}@${finding.version} ${finding.id} — ${finding.summary}`);
  console.log(`\n${parsed.packages.length} package versions checked; ${findings.length} advisory matches${parsed.skipped ? `; ${parsed.skipped} unsupported or unpinned entries skipped` : ""}.`);
  if (sarifPath) {
    await writeFile(path.resolve(sarifPath), `${JSON.stringify(toSarif(findings, path.basename(absolutePath)), null, 2)}\n`, "utf8");
    console.log(`SARIF written to ${path.resolve(sarifPath)}`);
  }
  if (threshold && findings.some((finding) => severityRank(details.get(finding.id)) >= thresholds[threshold])) process.exitCode = 1;
} catch (error) {
  console.error(`Dependency Watch: ${error instanceof Error ? error.message : "scan failed"}`);
  process.exitCode = 2;
}
