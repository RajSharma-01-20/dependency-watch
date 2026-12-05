import { aggregateParsedFiles, compareRecords, parseLockfile, severityRank, toStoredFinding } from "./scanner-core.js";

const HISTORY_KEY = "dependency-watch.history.v1";
const HISTORY_LIMIT = 40;
const LOCKFILE_NAMES = new Set(["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "pnpm-lock.yml", "yarn.lock", "requirements.txt", "requirements.lock", "poetry.lock", "uv.lock"]);
const IGNORED_DIRECTORY_NAMES = new Set([".git", "node_modules", ".venv", "venv", "site-packages", "vendor", "dist", "build", ".next", "coverage"]);
const MAX_REPOSITORY_LOCKFILES = 50;
const MAX_LOCKFILE_BYTES = 5 * 1024 * 1024;
const MAX_REPOSITORY_LOCKFILE_BYTES = 25 * 1024 * 1024;

const form = document.querySelector("#scan-form");
const repoInput = document.querySelector("#repo-input");
const fileInput = document.querySelector("#file-input");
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

fileInput.addEventListener("change", async () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  if (file.size > 5 * 1024 * 1024) { showError("Lockfiles must be smaller than 5 MB in this demo."); fileInput.value = ""; return; }
  await runScan(async () => ({ name: file.name, text: await file.text() }), file.name, `file:${file.name.toLowerCase()}`);
  fileInput.value = "";
});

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

async function loadFromRepository({ owner, repo }) {
  const base = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const metadata = await getJson(base, "GitHub");
  if (metadata.private) throw new Error("This repository is private. Choose a public repository or upload a lockfile.");
  const tree = await getJson(`${base}/git/trees/${encodeURIComponent(metadata.default_branch)}?recursive=1`, "GitHub");
  if (!Array.isArray(tree.tree)) throw new Error("GitHub did not return the repository file tree.");
  if (tree.truncated) throw new Error("GitHub truncated this repository’s file tree, so a complete scan isn’t possible. Upload its lockfiles directly.");
  const discoveredLockfiles = tree.tree.filter((entry) => entry.type === "blob" && LOCKFILE_NAMES.has(entry.path.split("/").at(-1).toLowerCase()) && !entry.path.split("/").some((part) => IGNORED_DIRECTORY_NAMES.has(part.toLowerCase())));
  const requirementLockDirectories = new Set(discoveredLockfiles.filter((entry) => entry.path.split("/").at(-1).toLowerCase() === "requirements.lock").map((entry) => entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/")) : ""));
  const lockfiles = discoveredLockfiles.filter((entry) => {
    if (entry.path.split("/").at(-1).toLowerCase() !== "requirements.txt") return true;
    const folder = entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/")) : "";
    return !requirementLockDirectories.has(folder);
  });
  if (!lockfiles.length) throw new Error("No supported dependency lockfiles were found in this repository. Add a supported lockfile or upload one directly.");
  if (lockfiles.length > MAX_REPOSITORY_LOCKFILES) throw new Error(`Found ${lockfiles.length} lockfiles. The repository scan limit is ${MAX_REPOSITORY_LOCKFILES}; upload the specific lockfiles you want to scan.`);
  const oversized = lockfiles.find((entry) => entry.size > MAX_LOCKFILE_BYTES);
  if (oversized) throw new Error(`${oversized.path} is larger than the 5 MB per-lockfile limit.`);
  if (lockfiles.reduce((total, entry) => total + (entry.size || 0), 0) > MAX_REPOSITORY_LOCKFILE_BYTES) throw new Error("The discovered lockfiles exceed the 25 MB total scan limit.");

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
    const isPythonLock = ["poetry.lock", "uv.lock"].includes(name.toLowerCase());
    const manifestPath = [folder, isPythonLock ? "pyproject.toml" : "package.json"].filter(Boolean).join("/");
    let manifest = null;
    if (treePaths.has(manifestPath) && manifestPath.endsWith("package.json")) {
      try { manifest = JSON.parse(await readText(manifestPath)); } catch { /* The lockfile remains usable without its optional manifest. */ }
    }
    return { path: lock.path, name, text: await readText(lock.path), manifest };
  }));
  return { files: sources, fileName: `${sources.length} lockfile${sources.length === 1 ? "" : "s"}` };
}

async function getJson(url, service) {
  const response = await fetch(url, { headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" } });
  if (response.status === 404) throw new Error("Repository not found, or it is not public.");
  if (response.status === 403 || response.status === 429) throw new Error(`${service} request limit reached. Try again later, or upload the lockfile directly.`);
  if (!response.ok) throw new Error(`${service} request failed (HTTP ${response.status}).`);
  return response.json();
}

async function runScan(loadFile, sourceLabel, sourceKey) {
  setBusy(true);
  resultsSection.hidden = true;
  showProgress("Connecting to GitHub and locating dependency lockfiles…");
  try {
    const input = await loadFile();
    const sources = input.files || [{ path: input.path || input.name, name: input.name, text: input.text, manifest: input.manifest }];
    const parsedSources = sources.map((file) => ({ path: file.path || file.name, parsed: parseLockfile(file.name || file.path.split("/").at(-1), file.text, file.manifest) }));
    const parsed = aggregateParsedFiles(parsedSources);
    if (!parsed.packages.length) {
      const parserMessage = parsedSources.map((source) => source.parsed.message).find(Boolean);
      throw new Error(parserMessage || `No exact package versions were found in ${parsed.files.length} supported lockfile${parsed.files.length === 1 ? "" : "s"}.`);
    }
    if (parsed.packages.length > 1000) throw new Error(`These lockfiles contain ${parsed.packages.length} unique packages. The demo limit is 1,000 per scan.`);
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
      findings: findings.map(toStoredFinding)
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
  document.querySelector("#result-title").textContent = record.findings.length ? "Issues to review" : "No known issues found";
  document.querySelector("#scan-meta").textContent = `${record.sourceLabel} · ${record.fileName} · ${formatDate(record.scannedAt)}`;
  const changes = compareRecords(record, previous);
  const counts = { Critical: 0, High: 0, Moderate: 0 };
  for (const item of record.findings) {
    const label = item.severity.toLowerCase();
    if (label === "critical") counts.Critical++;
    else if (label === "high") counts.High++;
    else if (label === "moderate" || label === "medium") counts.Moderate++;
  }
  const cards = [
    ["PACKAGES CHECKED", record.packageCount, ""],
    ["KNOWN ADVISORIES", record.findings.length, record.findings.length ? "danger" : "good"],
    ["HIGH / CRITICAL", counts.High + counts.Critical, counts.High + counts.Critical ? "danger" : ""],
    [previous ? "NEW SINCE LAST SCAN" : "NEW SINCE LAST SCAN", previous ? changes.added.length : "—", changes.added.length ? "danger" : ""]
  ];
  const grid = document.querySelector("#summary-grid"); grid.replaceChildren();
  for (const [label, value, mood] of cards) {
    const box = document.createElement("div"); box.className = `summary-box ${mood}`;
    box.innerHTML = "<span class='summary-label'></span><strong></strong>";
    box.querySelector(".summary-label").textContent = label; box.querySelector("strong").textContent = value; grid.append(box);
  }
  document.querySelector("#findings-caption").textContent = `${record.findings.length} advisory match${record.findings.length === 1 ? "" : "es"} · ${record.packageCount} exact version${record.packageCount === 1 ? "" : "s"} checked${record.skipped ? ` · ${record.skipped} unsupported or unpinned entr${record.skipped === 1 ? "y" : "ies"} skipped` : ""}`;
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
    const title = document.createElement("strong"); title.textContent = currentRecord.findings.length ? "No findings match these filters" : "No matching vulnerability records";
    const copy = document.createElement("span"); copy.textContent = currentRecord.findings.length ? "Change the severity filter or search term to see other results." : "OSV returned no known advisories for the exact package versions in this lockfile.";
    empty.append(title, copy); list.append(empty); return;
  }
  for (const item of findings) {
    const row = document.createElement("article"); row.className = "finding";
    const main = document.createElement("div");
    const name = document.createElement("div");
    const packageName = document.createElement("span"); packageName.className = "finding-name"; packageName.textContent = item.packageName;
    const version = document.createElement("span"); version.className = "finding-version"; version.textContent = `· v${item.version}`;
    name.append(packageName, version);
    const summary = document.createElement("div"); summary.className = "finding-summary"; summary.textContent = item.summary;
    const meta = document.createElement("div"); meta.className = "finding-meta";
    const badge = document.createElement("span"); badge.className = `badge ${item.severity.toLowerCase()}`; badge.textContent = item.severity.toUpperCase(); meta.append(badge);
    const link = document.createElement("a"); link.className = "advisory-link"; link.href = `https://osv.dev/vulnerability/${encodeURIComponent(item.id)}`; link.target = "_blank"; link.rel = "noopener noreferrer"; link.textContent = item.id; meta.append(link);
    const packageContext = document.createElement("span"); packageContext.className = "finding-context";
    packageContext.textContent = `${item.direct === true ? "Direct" : item.direct === false ? "Transitive" : "Dependency level unknown"} · ${item.scope === "unknown" ? "scope unknown" : item.scope}`;
    meta.append(packageContext);
    if (item.sourceFiles?.length) {
      const sourceFiles = document.createElement("span"); sourceFiles.className = "finding-context";
      sourceFiles.textContent = `Found in ${item.sourceFiles.join(", ")}`;
      meta.append(sourceFiles);
    }
    if (item.cvssScore !== null && item.cvssScore !== undefined) {
      const cvss = document.createElement("span"); cvss.className = "finding-context"; cvss.textContent = `CVSS ${item.cvssScore}`; meta.append(cvss);
    }
    main.append(name, summary, meta); row.append(main);
    const fix = document.createElement("div"); fix.className = "fixed-text"; fix.textContent = item.fixedVersions.length ? `Fixed in ${item.fixedVersions.join(", ")}` : "No fixed version listed"; row.append(fix); list.append(row);
  }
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

