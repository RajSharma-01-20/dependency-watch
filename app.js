import { aggregateParsedFiles, compareRecords, isSupportedLockfile, parseLockfile, severityRank, toStoredFinding } from "./scanner-core.js";

const HISTORY_KEY = "dependency-watch.history.v1";
const HISTORY_LIMIT = 40;
const IGNORED_DIRECTORY_NAMES = new Set([".git", ".dependency-watch", "node_modules", ".venv", "venv", "site-packages", "vendor", "dist", "build", ".next", "coverage", ".gradle", "target", "obj", "bin", ".dart_tool", "pods", "deriveddata"]);
const MAX_REPOSITORY_LOCKFILES = 50;
const MAX_LOCKFILE_BYTES = 5 * 1024 * 1024;
const MAX_REPOSITORY_LOCKFILE_BYTES = 25 * 1024 * 1024;

const form = document.querySelector("#scan-form");
const repoInput = document.querySelector("#repo-input");
const fileInput = document.querySelector("#file-input");
const folderInput = document.querySelector("#folder-input");
const statusPanel = document.querySelector("#status");
const resultsSection = document.querySelector("#results");
const scanButton = form.querySelector("button[type=submit]");
const historyList = document.querySelector("#history-list");

let scanHistory = loadHistory();
let currentRecord = null;
let previousRecord = null;
let currentFilter = "all";

document.querySelector("#example-button").addEventListener("click", () => {
  repoInput.value = "https://github.com/axios/axios";
  repoInput.focus();
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const repository = parseGitHubUrl(repoInput.value);
  if (!repository) return showError("Enter a public GitHub repository URL, for example https://github.com/owner/repository.");
  const label = `${repository.owner}/${repository.repo}`;
  await runScan(() => loadFromRepository(repository), label, `repo:${label.toLowerCase()}`);
});

fileInput.addEventListener("change", () => scanLocalFiles([...(fileInput.files || [])]));
folderInput.addEventListener("change", () => scanLocalFiles([...(folderInput.files || [])]));

document.querySelector("#export-button").addEventListener("click", exportCurrentReport);
document.querySelector("#finding-search").addEventListener("input", renderFindings);
document.querySelectorAll(".filter-button").forEach((button) => button.addEventListener("click", () => {
  currentFilter = button.dataset.filter;
  document.querySelectorAll(".filter-button").forEach((item) => item.classList.toggle("active", item === button));
  renderFindings();
}));

document.querySelector("#clear-history").addEventListener("click", () => {
  if (!scanHistory.length || !window.confirm("Clear scan history saved in this browser?")) return;
  scanHistory = [];
  localStorage.removeItem(HISTORY_KEY);
  renderHistory();
});

historyList.addEventListener("click", (event) => {
  const button = event.target.closest("[data-view-scan]");
  if (!button) return;
  const record = scanHistory.find((item) => item.id === button.dataset.viewScan);
  if (!record) return;
  currentRecord = record;
  previousRecord = scanHistory.find((item) => item.sourceKey === record.sourceKey && item.scannedAt < record.scannedAt) || null;
  currentFilter = "all";
  document.querySelectorAll(".filter-button").forEach((item) => item.classList.toggle("active", item.dataset.filter === "all"));
  document.querySelector("#finding-search").value = "";
  renderResults(record, previousRecord);
});

renderHistory();

function parseGitHubUrl(value) {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.hostname !== "github.com") return null;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length < 2 || ["settings", "features", "topics", "marketplace"].includes(parts[0])) return null;
    return { owner: parts[0], repo: parts[1].replace(/\.git$/i, "") };
  } catch { return null; }
}

async function scanLocalFiles(files) {
  if (!files.length) return;
  const selected = files
    .filter((file) => isSupportedLockfile(file.name) && !localFilePath(file).split("/").some((part) => IGNORED_DIRECTORY_NAMES.has(part.toLowerCase())))
    .sort((a, b) => localFilePath(a).localeCompare(localFilePath(b)));
  const lockDirectories = new Set(selected
    .filter((file) => ["requirements.lock", "requirements.lock.txt"].includes(file.name.toLowerCase()))
    .map((file) => localFilePath(file).split("/").slice(0, -1).join("/")));
  const lockfiles = selected.filter((file) => file.name.toLowerCase() !== "requirements.txt" || !lockDirectories.has(localFilePath(file).split("/").slice(0, -1).join("/")));
  if (!lockfiles.length) {
    folderInput.value = ""; fileInput.value = "";
    showError("No supported lockfiles were selected. Choose a project folder containing one of the lockfile types listed above.");
    return;
  }
  const issue = validateLockfileSizes(lockfiles);
  if (issue) {
    folderInput.value = ""; fileInput.value = ""; showError(issue); return;
  }
  const filesByPath = new Map(files.map((file) => [localFilePath(file), file]));
  const sources = await Promise.all(lockfiles.map(async (file) => {
    const path = localFilePath(file);
    const manifestName = manifestNameForLockfile(file.name);
    const manifestPath = manifestName ? [...filesByPath.keys()].find((candidate) => candidate === [...path.split("/").slice(0, -1), manifestName].filter(Boolean).join("/")) : null;
    const manifestFile = manifestPath ? filesByPath.get(manifestPath) : null;
    return {
      path,
      name: file.name,
      text: await file.text(),
      manifest: manifestFile ? await readManifestValue(manifestFile.name, await manifestFile.text()) : null
    };
  }));
  const directoryName = lockfiles[0].webkitRelativePath?.split("/")[0];
  const sourceLabel = directoryName && lockfiles.every((file) => file.webkitRelativePath) ? directoryName : `${lockfiles.length} selected lockfile${lockfiles.length === 1 ? "" : "s"}`;
  const identity = lockfiles.map(localFilePath).sort().join("|");
  await runScan(async () => ({ files: sources, fileName: `${sources.length} lockfile${sources.length === 1 ? "" : "s"}` }), sourceLabel, `local:${identity}`);
  folderInput.value = ""; fileInput.value = "";
}

function localFilePath(file) { return file.webkitRelativePath || file.name; }

function validateLockfileSizes(files) {
  if (files.length > MAX_REPOSITORY_LOCKFILES) return `This scan found ${files.length} supported lockfiles. The limit is ${MAX_REPOSITORY_LOCKFILES}; choose fewer lockfiles.`;
  const oversized = files.find((file) => file.size > MAX_LOCKFILE_BYTES);
  if (oversized) return `${localFilePath(oversized)} is larger than the 5 MB per-file limit.`;
  if (files.reduce((sum, file) => sum + file.size, 0) > MAX_REPOSITORY_LOCKFILE_BYTES) return "The selected lockfiles exceed the 25 MB total scan limit.";
  return "";
}

function manifestNameForLockfile(name) {
  const lower = name.toLowerCase();
  if (["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "pnpm-lock.yml", "yarn.lock"].includes(lower)) return "package.json";
  if (["poetry.lock", "uv.lock", "requirements.txt", "requirements.lock", "requirements.lock.txt"].includes(lower)) return "pyproject.toml";
  if (lower === "composer.lock") return "composer.json";
  if (lower === "cargo.lock") return "Cargo.toml";
  if (lower === "go.sum") return "go.mod";
  return null;
}

async function readManifestValue(name, text) {
  if (name.toLowerCase().endsWith(".json")) {
    try { return JSON.parse(text); } catch { return null; }
  }
  return text;
}

async function loadFromRepository({ owner, repo }) {
  const base = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const metadata = await getJson(base, "GitHub");
  if (metadata.private) throw new Error("This repository is private. Choose its project folder on your device to scan it locally.");
  const tree = await getJson(`${base}/git/trees/${encodeURIComponent(metadata.default_branch)}?recursive=1`, "GitHub");
  if (!Array.isArray(tree.tree)) throw new Error("GitHub did not return the repository file tree.");
  if (tree.truncated) throw new Error("GitHub shortened this repository’s file list, so a complete scan can’t be confirmed. Choose the project folder on your device to scan it locally.");
  const discoveredLockfiles = tree.tree.filter((entry) => entry.type === "blob" && isSupportedLockfile(entry.path) && !entry.path.split("/").some((part) => IGNORED_DIRECTORY_NAMES.has(part.toLowerCase())));
  const requirementLockDirectories = new Set(discoveredLockfiles.filter((entry) => ["requirements.lock", "requirements.lock.txt"].includes(entry.path.split("/").at(-1).toLowerCase())).map((entry) => entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/")) : ""));
  const lockfiles = discoveredLockfiles.filter((entry) => {
    if (entry.path.split("/").at(-1).toLowerCase() !== "requirements.txt") return true;
    const folder = entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/")) : "";
    return !requirementLockDirectories.has(folder);
  });
  if (!lockfiles.length) throw new Error("No supported dependency lockfiles were found. Choose a local project folder or select lockfiles directly.");
  const sizeIssue = validateLockfileSizes(lockfiles.map((entry) => ({ ...entry, name: entry.path })));
  if (sizeIssue) throw new Error(sizeIssue.replace(/^This scan found/, "Found").replace(/; choose fewer lockfiles\.$/, "; upload the specific lockfiles you want to scan."));

  const treePaths = new Set(tree.tree.filter((entry) => entry.type === "blob").map((entry) => entry.path));
  const textCache = new Map();
  const readText = async (filePath) => {
    if (textCache.has(filePath)) return textCache.get(filePath);
    const branchPath = metadata.default_branch.split("/").map(encodeURIComponent).join("/");
    const fileUrl = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${branchPath}/${filePath.split("/").map(encodeURIComponent).join("/")}`;
    const response = await fetch(fileUrl, { headers: { Accept: "text/plain" } });
    if (!response.ok) throw new Error(`Could not read ${filePath} from GitHub (HTTP ${response.status}).`);
    const text = await response.text();
    if (new TextEncoder().encode(text).length > MAX_LOCKFILE_BYTES) throw new Error(`${filePath} is larger than the 5 MB per-file limit.`);
    textCache.set(filePath, text);
    return text;
  };
  const sources = await Promise.all(lockfiles.map(async (lock) => {
    const folder = lock.path.includes("/") ? lock.path.slice(0, lock.path.lastIndexOf("/")) : "";
    const name = lock.path.split("/").at(-1);
    const manifestName = manifestNameForLockfile(name);
    const manifestPath = [folder, manifestName].filter(Boolean).join("/");
    let manifest = null;
    if (manifestName && treePaths.has(manifestPath)) {
      manifest = await readManifestValue(manifestName, await readText(manifestPath));
    }
    return { path: lock.path, name, text: await readText(lock.path), manifest };
  }));
  return { files: sources, fileName: `${sources.length} lockfile${sources.length === 1 ? "" : "s"}` };
}

async function getJson(url, service) {
  const response = await fetch(url, { headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" } });
  if (response.status === 404) throw new Error("Repository not found or not public. For a private repository, choose its project folder on your device.");
  if (response.status === 403 || response.status === 429) throw new Error(`${service} request limit reached. Try again later, or choose the local project folder.`);
  if (!response.ok) throw new Error(`${service} request failed (HTTP ${response.status}).`);
  return response.json();
}

async function runScan(loadFile, sourceLabel, sourceKey) {
  setBusy(true);
  resultsSection.hidden = true;
  showProgress("Reading dependency files and preparing package versions…");
  try {
    const input = await loadFile();
    const sources = input.files || [{ path: input.path || input.name, name: input.name, text: input.text, manifest: input.manifest }];
    const parsedSources = sources.map((file) => ({ path: file.path || file.name, parsed: parseLockfile(file.name || file.path.split("/").at(-1), file.text, file.manifest) }));
    const parsed = aggregateParsedFiles(parsedSources);
    if (!parsed.packages.length) {
      const parserMessage = parsedSources.map((source) => source.parsed.message).find(Boolean);
      throw new Error(parserMessage || `No exact package versions were found in ${parsed.files.length} supported lockfile${parsed.files.length === 1 ? "" : "s"}.`);
    }
    if (parsed.packages.length > 5000) throw new Error(`These lockfiles contain ${parsed.packages.length} unique packages. The scan limit is 5,000 per scan.`);
    showProgress(`Checking ${parsed.packages.length} exact package versions against OSV…`);
    const findings = await queryOsv(parsed.packages);
    const previous = getLatestRecord(sourceKey);
    const record = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      sourceKey,
      sourceLabel,
      fileName: input.fileName || (parsed.files.length === 1 ? parsed.files[0] : `${parsed.files.length} lockfiles`),
      lockfiles: parsed.files,
      scannedAt: new Date().toISOString(),
      packageCount: parsed.packages.length,
      skipped: parsed.skipped || 0,
      skippedReasons: parsed.skippedReasons || {},
      findings: findings.map((finding) => {
        const stored = toStoredFinding(finding);
        const guidance = getFixGuidance(stored);
        return { ...stored, remediation: guidance.copy, suggestedCommand: guidance.command || null };
      })
    };
    currentRecord = record;
    previousRecord = previous;
    scanHistory = [record, ...scanHistory].slice(0, HISTORY_LIMIT);
    persistHistory();
    renderHistory();
    renderResults(record, previous);
    statusPanel.hidden = true;
  } catch (error) {
    showError(error instanceof Error ? error.message : "The scan could not be completed.");
  } finally { setBusy(false); }
}

async function queryOsv(packages) {
  const all = [];
  for (let start = 0; start < packages.length; start += 100) {
    const chunk = packages.slice(start, start + 100);
    const response = await fetch("https://api.osv.dev/v1/querybatch", {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ queries: chunk.map((pkg) => ({ package: { name: pkg.name, ecosystem: pkg.ecosystem }, version: pkg.version })) })
    });
    if (!response.ok) throw new Error(`OSV could not be reached (HTTP ${response.status}). Please try again.`);
    const data = await response.json();
    for (let i = 0; i < (data.results || []).length; i++) {
      for (const vulnerability of data.results[i].vulns || []) if (vulnerability.id) all.push({ pkg: chunk[i], id: vulnerability.id });
    }
  }
  const ids = [...new Set(all.map((item) => item.id))];
  const details = new Map();
  for (let i = 0; i < ids.length; i += 6) {
    const batch = ids.slice(i, i + 6);
    const values = await Promise.all(batch.map(async (id) => {
      const response = await fetch(`https://api.osv.dev/v1/vulns/${encodeURIComponent(id)}`, { headers: { Accept: "application/json" } });
      if (!response.ok) return [id, null];
      return [id, await response.json()];
    }));
    values.forEach(([id, value]) => details.set(id, value));
  }
  return all.map((item) => ({ ...item, detail: details.get(item.id) })).sort((a, b) => severityRank(b.detail) - severityRank(a.detail) || a.pkg.name.localeCompare(b.pkg.name));
}

function renderResults(record, previous) {
  document.querySelector("#result-title").textContent = record.findings.length
    ? `Review ${record.findings.length} ${record.findings.length === 1 ? "dependency" : "dependencies"}`
    : "No known issues found";
  document.querySelector("#scan-meta").textContent = `${record.sourceLabel} · ${formatDate(record.scannedAt)}`;
  const changes = compareRecords(record, previous);
  const lockfileCount = record.lockfiles?.length || 1;
  const cards = [
    ["Versions checked", record.packageCount, ""],
    ["Lockfiles scanned", lockfileCount, ""],
    ["Known issues", record.findings.length, record.findings.length ? "danger" : "good"]
  ];
  const grid = document.querySelector("#summary-grid"); grid.replaceChildren();
  for (const [label, value, mood] of cards) {
    const box = document.createElement("div"); box.className = `summary-box ${mood}`;
    box.innerHTML = "<span class='summary-label'></span><strong></strong>";
    box.querySelector(".summary-label").textContent = label; box.querySelector("strong").textContent = value; grid.append(box);
  }
  document.querySelector("#findings-caption").textContent = `${record.findings.length} match${record.findings.length === 1 ? "" : "es"} among ${record.packageCount} pinned package versions`;
  const coverageNote = document.querySelector("#coverage-note");
  coverageNote.hidden = !record.skipped;
  coverageNote.textContent = record.skipped
    ? `Coverage note: ${record.skipped} entries were not checked (${Object.entries(record.skippedReasons || {}).map(([reason, count]) => `${count} ${describeSkippedReason(reason)}`).join("; ") || "the lockfile format could not identify an exact package version"}). They are not included in these results.`
    : "";
  const changeSummary = document.querySelector("#change-summary");
  changeSummary.hidden = false; changeSummary.replaceChildren();
  if (changes.isFirst) {
    changeSummary.className = "change-summary first-scan";
    changeSummary.textContent = "First scan for this source. Scan it again later to see which findings are new or resolved.";
  } else {
    changeSummary.className = "change-summary";
    const added = document.createElement("span"); added.className = changes.added.length ? "change-added" : "change-neutral"; added.textContent = `${changes.added.length} new`;
    const resolved = document.createElement("span"); resolved.className = "change-resolved"; resolved.textContent = `${changes.resolved.length} resolved`;
    const when = document.createElement("span"); when.className = "change-previous"; when.textContent = `Compared with scan from ${formatDate(previous.scannedAt)}`;
    changeSummary.append(added, resolved, when);
  }
  currentRecord = record; previousRecord = previous;
  document.querySelector("#export-button").disabled = false;
  renderFindings();
  resultsSection.hidden = false;
}

function describeSkippedReason(reason) {
  return ({
    non_exact_version: "versions were not pinned to one exact release",
    missing_or_non_exact_version: "lock entries lacked an exact release",
    missing_package_name: "entries lacked package names",
    unsupported_requirement_syntax: "dependency syntax is not supported",
    unsupported_source: "packages came from a non-registry source"
  })[reason] || `${reason.replaceAll("_", " ")} entries`;
}

function renderFindings() {
  if (!currentRecord) return;
  const query = document.querySelector("#finding-search").value.trim().toLowerCase();
  const findings = currentRecord.findings.filter((item) => {
    const matchesFilter = currentFilter === "all" || item.severity.toLowerCase() === currentFilter || (currentFilter === "moderate" && item.severity.toLowerCase() === "medium");
    const text = `${item.packageName} ${item.version} ${item.id} ${item.summary}`.toLowerCase();
    return matchesFilter && (!query || text.includes(query));
  });
  const list = document.querySelector("#findings-list"); list.replaceChildren();
  if (!findings.length) {
    const empty = document.createElement("div"); empty.className = "empty-findings";
    const title = document.createElement("strong"); title.textContent = currentRecord.findings.length ? "No issues match these filters" : "No known issues in the versions checked";
    const copy = document.createElement("span"); copy.textContent = currentRecord.findings.length ? "Change the severity filter or search term to see other results." : "OSV did not return a known advisory for the pinned versions in these lockfiles. This does not cover unpinned or unsupported dependencies.";
    empty.append(title, copy); list.append(empty); return;
  }
  for (const item of findings) {
    const row = document.createElement("article"); row.className = "finding";
    const top = document.createElement("div"); top.className = "finding-top";
    const name = document.createElement("div");
    const packageName = document.createElement("span"); packageName.className = "finding-name"; packageName.textContent = item.packageName;
    const version = document.createElement("span"); version.className = "finding-version"; version.textContent = item.version;
    name.append(packageName, version);
    const badge = document.createElement("span"); badge.className = `badge ${item.severity.toLowerCase()}`; badge.textContent = item.severity === "Unrated" ? "SEVERITY NOT RATED" : `${item.severity.toUpperCase()} SEVERITY`;
    top.append(name, badge);
    const summary = document.createElement("p"); summary.className = "finding-summary"; summary.textContent = item.summary;
    const why = document.createElement("div"); why.className = "plain-line"; why.textContent = "What this means";
    const explanation = document.createElement("p"); explanation.className = "finding-explanation";
    explanation.textContent = item.ecosystem === "Go"
      ? `OSV lists an advisory for this version. Go's go.sum can keep checksums for older versions, so confirm this version is selected by your current build before updating.`
      : `OSV lists a security advisory for this exact version of ${item.packageName}. Review the advisory details below before choosing an update.`;
    const guidance = item.remediation ? { copy: item.remediation, command: item.suggestedCommand } : getFixGuidance(item);
    const fixBox = document.createElement("div"); fixBox.className = "fix-box";
    const fixHeading = document.createElement("div"); fixHeading.className = "fix-heading"; fixHeading.textContent = "How to fix it";
    const fixCopy = document.createElement("p"); fixCopy.className = "fix-copy"; fixCopy.textContent = guidance.copy;
    fixBox.append(fixHeading, fixCopy);
    if (guidance.command) { const command = document.createElement("code"); command.className = "fix-command"; command.textContent = guidance.command; fixBox.append(command); }
    const meta = document.createElement("div"); meta.className = "finding-meta";
    const relationship = document.createElement("span"); relationship.className = "finding-context"; relationship.textContent = relationshipText(item.direct);
    const scope = document.createElement("span"); scope.className = "finding-context"; scope.textContent = scopeText(item.scope);
    meta.append(relationship, scope);
    const link = document.createElement("a"); link.className = "advisory-link"; link.href = `https://osv.dev/vulnerability/${encodeURIComponent(item.id)}`; link.target = "_blank"; link.rel = "noopener noreferrer"; link.textContent = `Read advisory ${item.id} ↗`; meta.append(link);
    if (item.sourceFiles?.length) {
      const sourceFiles = document.createElement("span"); sourceFiles.className = "finding-context";
      sourceFiles.textContent = `Lockfile: ${item.sourceFiles.join(", ")}`;
      meta.append(sourceFiles);
    }
    if (item.cvssScore !== null && item.cvssScore !== undefined) {
      const cvss = document.createElement("span"); cvss.className = "finding-context"; cvss.textContent = `CVSS ${item.cvssScore}`; meta.append(cvss);
    }
    row.append(top, summary, why, explanation, fixBox, meta); list.append(row);
  }
}

function relationshipText(direct) {
  if (direct === true) return "Added directly to this project";
  if (direct === false) return "Brought in by another package";
  return "Dependency path not determined";
}

function scopeText(scope) {
  if (scope === "production") return "Used by the app";
  if (scope === "development") return "Used for development or builds";
  if (scope === "optional") return "Optional dependency";
  if (scope === "mixed") return "Used in multiple contexts";
  return "Usage context not determined";
}

function getFixGuidance(item) {
  const fixed = item.fixedVersions?.[0];
  const source = (item.sourceFiles?.[0] || "").toLowerCase();
  const packageName = item.packageName;
  const lockfile = item.sourceFiles?.[0] || "the lockfile";
  if (!fixed) {
    return { copy: "OSV has not listed a fixed release for this advisory. Open the advisory for maintainer guidance or a mitigation." };
  }
  if (item.direct === false) {
    return {
      copy: `Another dependency brings ${packageName} into the project. Find and update that parent package, then upgrade ${packageName} to ${fixed} or a later compatible version and regenerate ${lockfile}.`,
      command: dependencyWhyCommand(item, source)
    };
  }
  if (item.direct !== true) {
    return { copy: `A fixed release is listed: ${fixed}. First check which package or tool manages ${packageName}, update it to this release or a later compatible one, then refresh ${lockfile}.` };
  }
  const command = directUpdateCommand(item, source, fixed);
  const copy = `Update ${packageName} to ${fixed} or a later compatible release, then regenerate and commit the lockfile.`;
  return { copy, command };
}

function directUpdateCommand(item, source, fixed) {
  const name = item.packageName;
  if (item.ecosystem === "npm") {
    const manager = source.includes("pnpm-lock") ? "pnpm add" : source.includes("yarn.lock") ? "yarn add" : "npm install";
    return `${manager} ${name}@${fixed}`;
  }
  if (item.ecosystem === "PyPI") {
    if (source.includes("poetry.lock")) return `poetry update ${name}`;
    if (source.includes("uv.lock")) return `uv lock --upgrade-package ${name}`;
    if (source.includes("pipfile.lock")) return `pipenv update ${name}`;
    return `Set ${name}==${fixed} in the requirements file, then reinstall`;
  }
  if (item.ecosystem === "crates.io") return `cargo update -p ${name} --precise ${fixed}`;
  if (item.ecosystem === "Go") return `Confirm with go list -m all, then run go get ${name}@${fixed}`;
  if (item.ecosystem === "RubyGems") return `bundle update ${name}`;
  if (item.ecosystem === "Packagist") return `composer update ${name} --with-dependencies`;
  if (item.ecosystem === "Maven") return "Update the version in your Gradle build file, then run ./gradlew dependencies --write-locks";
  if (item.ecosystem === "Hex") return `mix deps.update ${name}`;
  if (item.ecosystem === "Pub") return `dart pub upgrade ${name}`;
  if (item.ecosystem === "NuGet") return `Set ${name} to ${fixed} in your .csproj, then run dotnet restore`;
  if (item.ecosystem === "SwiftURL") return `Update the version in Package.swift, then run swift package resolve`;
  return "Update the package to the fixed release in your package manager, then regenerate the lockfile";
}

function dependencyWhyCommand(item, source) {
  const name = item.packageName;
  if (item.ecosystem === "npm") return source.includes("pnpm-lock") ? `pnpm why ${name}` : source.includes("yarn.lock") ? `yarn why ${name}` : `npm explain ${name}`;
  if (item.ecosystem === "Go") return `go mod why -m ${name}`;
  if (item.ecosystem === "crates.io") return `cargo tree -i ${name}`;
  if (item.ecosystem === "Packagist") return `composer why ${name}`;
  return "Use your package manager's dependency tree to find which direct package brings this one in.";
}

function renderHistory() {
  historyList.replaceChildren();
  if (!scanHistory.length) {
    const empty = document.createElement("div"); empty.className = "history-empty";
    empty.textContent = "Scans you run will appear here. History stays in this browser.";
    historyList.append(empty); return;
  }
  for (const record of scanHistory) {
    const previous = scanHistory.find((item) => item.sourceKey === record.sourceKey && item.scannedAt < record.scannedAt);
    const changes = compareRecords(record, previous);
    const entry = document.createElement("article"); entry.className = "history-entry";
    const info = document.createElement("div"); info.className = "history-info";
    const title = document.createElement("strong"); title.textContent = record.sourceLabel;
    const meta = document.createElement("span"); meta.textContent = `${record.fileName} · ${formatDate(record.scannedAt)}`;
    info.append(title, meta);
    const stats = document.createElement("div"); stats.className = "history-stats";
    const advisories = document.createElement("span"); advisories.className = record.findings.length ? "history-alert" : "history-clean"; advisories.textContent = `${record.findings.length} ${record.findings.length === 1 ? "advisory" : "advisories"}`;
    stats.append(advisories);
    if (previous) { const delta = document.createElement("span"); delta.textContent = `+${changes.added.length} / −${changes.resolved.length}`; stats.append(delta); }
    const view = document.createElement("button"); view.className = "history-view"; view.type = "button"; view.dataset.viewScan = record.id; view.textContent = "View";
    entry.append(info, stats, view); historyList.append(entry);
  }
}

function exportCurrentReport() {
  if (!currentRecord) return;
  const report = { product: "Dependency Watch", generatedAt: new Date().toISOString(), scan: currentRecord, comparedWith: previousRecord?.scannedAt || null, changes: compareRecords(currentRecord, previousRecord) };
  const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob); const anchor = document.createElement("a");
  anchor.href = url; anchor.download = `dependency-watch-${slug(currentRecord.sourceLabel)}-${currentRecord.scannedAt.slice(0, 10)}.json`;
  document.body.append(anchor); anchor.click(); anchor.remove(); URL.revokeObjectURL(url);
}

function loadHistory() {
  try { const value = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]"); return Array.isArray(value) ? value.slice(0, HISTORY_LIMIT) : []; }
  catch { return []; }
}
function persistHistory() {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(scanHistory)); }
  catch { showError("This browser could not save scan history. The current scan is still available until you leave the page."); }
}
function getLatestRecord(sourceKey) { return scanHistory.find((item) => item.sourceKey === sourceKey) || null; }
function formatDate(value) { return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value)); }
function slug(value) { return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "scan"; }
function setBusy(busy) { scanButton.disabled = busy; scanButton.querySelector("span:first-child").textContent = busy ? "Scanning…" : "Scan project"; }
function showProgress(message) {
  statusPanel.className = "status-panel"; statusPanel.innerHTML = "<div class='status-line'><span class='spinner'></span><span></span></div>";
  statusPanel.querySelector(".status-line span:last-child").textContent = message; statusPanel.hidden = false;
}
function showError(message) { statusPanel.className = "status-panel error"; statusPanel.textContent = message; statusPanel.hidden = false; }

