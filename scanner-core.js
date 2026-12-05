const VERSION_PATTERN = /^[vV]?\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z.-]+)?$/;

export function parseLockfile(fileName, text, manifest = null) {
  const lower = fileName.toLowerCase();
  if (lower === "package-lock.json" || lower === "npm-shrinkwrap.json" || lower.endsWith(".json")) return parseNpmLock(text, manifest);
  if (lower === "pnpm-lock.yaml" || lower === "pnpm-lock.yml") return parsePnpmLock(text, manifest);
  if (lower === "yarn.lock") return parseYarnLock(text, manifest);
  if (lower === "requirements.lock" || lower === "requirements.lock.txt") return parseRequirements(text, true);
  if (lower === "requirements.txt" || lower.endsWith(".txt")) return parseRequirements(text);
  if (lower === "poetry.lock" || lower === "uv.lock") return parseTomlLock(text, manifest);
  return { packages: [], skipped: 0, message: "Choose package-lock.json, pnpm-lock.yaml, yarn.lock, requirements.txt or requirements.lock, poetry.lock, or uv.lock." };
}

function parseNpmLock(text, manifest) {
  let lock;
  try { lock = JSON.parse(text); } catch { return failed("That file is not valid JSON."); }
  if (!lock.packages && !lock.dependencies) return failed("This JSON file is not an npm package-lock.json.");
  const direct = directPackages(manifest);
  const packages = new Map(); let skipped = 0;
  if (lock.packages) {
    const root = lock.packages[""] || {};
    addManifestPackages(direct, root.dependencies, "production");
    addManifestPackages(direct, root.devDependencies, "development");
    addManifestPackages(direct, root.optionalDependencies, "optional");
    for (const [path, value] of Object.entries(lock.packages)) {
      if (!path || !value?.version) continue;
      if (!isExactVersion(value.version)) { skipped++; continue; }
      const name = value.name || packageNameFromPath(path);
      if (!name) { skipped++; continue; }
      const directInfo = direct.get(name);
      addPackage(packages, name, value.version, "npm", directInfo?.direct ?? (direct.size ? false : null), directInfo?.scope || npmScope(value));
    }
  } else {
    addManifestPackages(direct, manifest?.dependencies, "production");
    addManifestPackages(direct, manifest?.devDependencies, "development");
    const walk = (dependencies) => {
      for (const [name, value] of Object.entries(dependencies || {})) {
        if (value?.version && isExactVersion(value.version)) {
          const directInfo = direct.get(name);
          addPackage(packages, name, value.version, "npm", directInfo?.direct ?? (direct.size ? false : null), directInfo?.scope || npmScope(value));
        } else if (value?.version) skipped++;
        walk(value?.dependencies);
      }
    };
    walk(lock.dependencies);
  }
  return parsed(packages, skipped);
}

function parsePnpmLock(text, manifest) {
  if (!/^lockfileVersion:\s*["']?(?:5|6|9)\./m.test(text)) return failed("Unsupported pnpm lockfile version. Supported versions are 5, 6, and 9.");
  const direct = directPackages(manifest);
  const packages = new Map(); let skipped = 0; let inPackages = false; let header = null; let block = [];
  const flush = () => {
    if (!header) return;
    const body = block.join("\n");
    const parsedKey = parsePnpmKey(header);
    const name = (body.match(/^\s{4}name:\s*["']?([^\s"']+)/m) || [])[1] || parsedKey?.name;
    const version = (body.match(/^\s{4}version:\s*["']?([^\s"']+)/m) || [])[1] || parsedKey?.version;
    if (!name || !version || !isExactVersion(version)) { skipped++; header = null; block = []; return; }
    const directInfo = direct.get(name);
    addPackage(packages, name, version, "npm", directInfo?.direct ?? (direct.size ? false : null), directInfo?.scope || "unknown");
    header = null; block = [];
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^(packages|snapshots):\s*$/.test(line)) { flush(); inPackages = line.startsWith("packages:"); continue; }
    if (!inPackages) continue;
    const match = line.match(/^ {2}["']?(.+?)["']?:\s*$/);
    if (match) { flush(); header = match[1]; block = []; continue; }
    if (header && /^ {4}/.test(line)) block.push(line);
  }
  flush();
  return parsed(packages, skipped);
}

function parsePnpmKey(key) {
  let value = key.replace(/^\//, "").replace(/\([^)]*\)$/, "");
  const separator = value.lastIndexOf("@");
  if (separator > 0) return { name: value.slice(0, separator), version: value.slice(separator + 1) };
  const legacy = value.match(/^(@[^/]+\/[^/]+|[^/]+)\/(\d[^/]*)$/);
  return legacy ? { name: legacy[1], version: legacy[2] } : null;
}

function parseYarnLock(text, manifest) {
  const direct = directPackages(manifest);
  const packages = new Map(); let skipped = 0; let currentNames = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith("#") || line.startsWith("__metadata:") || line.startsWith(" ")) {
      const version = line.match(/^\s+version(?:\s*:\s*|\s+)["']?([^\s"']+)/);
      if (version && currentNames.length) {
        for (const spec of currentNames) {
          const name = packageNameFromSelector(spec);
          if (!name || !isExactVersion(version[1])) { skipped++; continue; }
          const directInfo = direct.get(name);
          addPackage(packages, name, version[1], "npm", directInfo?.direct ?? (direct.size ? false : null), directInfo?.scope || "unknown");
        }
      }
      continue;
    }
    if (!line.endsWith(":")) continue;
    currentNames = splitYarnSelectors(line.slice(0, -1)).filter((item) => !item.startsWith("__metadata"));
  }
  return parsed(packages, skipped);
}

function splitYarnSelectors(header) {
  const output = []; let token = ""; let quote = null;
  for (const char of header) {
    if ((char === "'" || char === '"') && (!quote || quote === char)) quote = quote ? null : char;
    else if (char === "," && !quote) { push(); continue; }
    token += char;
  }
  push();
  function push() { const value = token.trim().replace(/^['"]|['"]$/g, ""); if (value) output.push(value); token = ""; }
  return output;
}

function packageNameFromSelector(selector) {
  const at = selector.lastIndexOf("@");
  if (at <= 0) return null;
  const name = selector.slice(0, at);
  return name || null;
}

function parseRequirements(text, generatedLock = false) {
  const packages = new Map(); let skipped = 0;
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index];
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#") || line.startsWith("-")) continue;
    const match = line.match(/^([A-Za-z0-9_.-]+)(?:\[[^\]]+\])?\s*==\s*([^\s;#]+)/);
    if (!match || !isExactVersion(match[2])) { skipped++; continue; }
    const metadata = [];
    for (let next = index + 1; next < lines.length; next++) {
      const detail = lines[next].trim();
      if (detail && !detail.startsWith("#") && !detail.startsWith("--hash=") && !detail.endsWith("\\")) break;
      metadata.push(detail);
    }
    const direct = generatedLock
      ? (/\bvia\s+-r\s+/i.test(metadata.join("\n")) ? true : (/\bvia\b/i.test(metadata.join("\n")) ? false : null))
      : true;
    addPackage(packages, normalizePythonName(match[1]), match[2], "PyPI", direct, "production");
  }
  return parsed(packages, skipped);
}

function parseTomlLock(text, manifest) {
  const direct = directPackages(manifest);
  const packages = new Map(); let skipped = 0; let section = null; let name = null; let version = null;
  const flush = () => {
    if (!section) return;
    if (!name || !version || !isExactVersion(version)) skipped++;
    else {
      const normalized = normalizePythonName(name); const directInfo = direct.get(normalized);
      addPackage(packages, normalized, version, "PyPI", directInfo?.direct ?? (direct.size ? false : null), directInfo?.scope || "unknown");
    }
    section = null; name = null; version = null;
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^\[\[package\]\]\s*$/.test(line)) { flush(); section = "package"; continue; }
    if (/^\[\[/.test(line)) { flush(); continue; }
    if (section !== "package") continue;
    const n = line.match(/^name\s*=\s*["']([^"']+)["']/); if (n) name = n[1];
    const v = line.match(/^version\s*=\s*["']([^"']+)["']/); if (v) version = v[1];
  }
  flush();
  return parsed(packages, skipped);
}

export function directPackages(manifest) {
  const result = new Map();
  if (!manifest || typeof manifest !== "object") return result;
  addManifestPackages(result, manifest.dependencies, "production");
  addManifestPackages(result, manifest.devDependencies, "development");
  addManifestPackages(result, manifest.optionalDependencies, "optional");
  for (const dependency of manifest.project?.dependencies || []) if (dependency?.name) result.set(normalizePythonName(dependency.name), { direct: true, scope: "production" });
  for (const group of Object.values(manifest["dependency-groups"] || {})) for (const dependency of group || []) if (dependency?.name) result.set(normalizePythonName(dependency.name), { direct: true, scope: "development" });
  return result;
}

function addManifestPackages(map, values, scope) {
  for (const name of Object.keys(values || {})) map.set(name, { direct: true, scope });
}

function npmScope(value) { return value.dev ? "development" : value.optional ? "optional" : "unknown"; }
function normalizePythonName(name) { return name.replace(/[-_.]+/g, "-").toLowerCase(); }
function addPackage(map, name, version, ecosystem, direct, scope) {
  if (!name || !version) return;
  const key = `${ecosystem}|${name.toLowerCase()}|${version}`;
  const current = map.get(key);
  map.set(key, { name, version: String(version), ecosystem, direct: direct ?? current?.direct ?? null, scope: scope || current?.scope || "unknown" });
}
function parsed(packages, skipped) { return { packages: [...packages.values()], skipped }; }
function failed(message) { return { packages: [], skipped: 0, message }; }
function isExactVersion(value) { return VERSION_PATTERN.test(String(value)); }

export function aggregateParsedFiles(sources) {
  const packages = new Map();
  const files = [];
  let skipped = 0;
  for (const source of sources) {
    const sourcePath = source.path || source.name || "unknown lockfile";
    files.push(sourcePath);
    skipped += source.parsed?.skipped || 0;
    for (const item of source.parsed?.packages || []) {
      const key = `${item.ecosystem}|${item.name.toLowerCase()}|${item.version}`;
      const existing = packages.get(key);
      if (!existing) {
        packages.set(key, { ...item, sourcePaths: [sourcePath] });
        continue;
      }
      const directValues = new Set([existing.direct, item.direct].filter((value) => value === true || value === false));
      const scopes = new Set([existing.scope, item.scope].filter((value) => value && value !== "unknown"));
      packages.set(key, {
        ...existing,
        direct: directValues.size === 1 ? [...directValues][0] : null,
        scope: scopes.size === 0 ? "unknown" : scopes.size === 1 ? [...scopes][0] : "mixed",
        sourcePaths: [...new Set([...existing.sourcePaths, sourcePath])]
      });
    }
  }
  return { packages: [...packages.values()], skipped, files };
}

export function packageNameFromPath(path) {
  const pieces = path.split("node_modules/");
  if (pieces.length < 2) return null;
  const tail = pieces.at(-1).split("/");
  return tail[0]?.startsWith("@") ? tail.slice(0, 2).join("/") : tail[0];
}

export function severity(detail) {
  const values = [detail?.database_specific?.severity, ...(detail?.severity || []).map((item) => item.type === "ECOSYSTEM" ? item.score : "")].filter(Boolean);
  for (const value of values) if (/critical|high|moderate|medium|low/i.test(value)) return value.match(/critical|high|moderate|medium|low/i)[0];
  return "Unrated";
}

export function severityRank(detail) {
  const label = severity(detail).toLowerCase();
  return ({ critical: 4, high: 3, moderate: 2, medium: 2, low: 1 })[label] || 0;
}

export function fixedVersions(detail) {
  const found = [];
  for (const affected of detail?.affected || []) for (const range of affected.ranges || []) for (const event of range.events || []) if (event.fixed) found.push(event.fixed);
  return [...new Set(found)].slice(0, 3);
}

export function cvssScore(detail) {
  const scores = (detail?.severity || []).map((item) => item.score).filter((value) => /^\d+(?:\.\d+)?$/.test(String(value)));
  if (scores.length) return Number(scores[0]);
  const score = detail?.database_specific?.cvss?.score;
  return typeof score === "number" ? score : null;
}

export function toStoredFinding(item) {
  const detail = item.detail || {};
  return {
    packageName: item.pkg.name,
    version: item.pkg.version,
    ecosystem: item.pkg.ecosystem,
    sourceFiles: item.pkg.sourcePaths || [],
    direct: item.pkg.direct ?? null,
    scope: item.pkg.scope || "unknown",
    id: item.id,
    summary: detail.summary || detail.id || item.id,
    severity: severity(detail),
    cvssScore: cvssScore(detail),
    fixedVersions: fixedVersions(detail)
  };
}

export function findingKey(item) { return `${item.ecosystem}|${item.packageName.toLowerCase()}|${item.id}`; }

export function compareRecords(current, previous) {
  if (!previous) return { isFirst: true, added: [], resolved: [] };
  const currentMap = new Map(current.findings.map((item) => [findingKey(item), item]));
  const previousMap = new Map(previous.findings.map((item) => [findingKey(item), item]));
  return {
    isFirst: false,
    added: [...currentMap].filter(([key]) => !previousMap.has(key)).map(([, item]) => item),
    resolved: [...previousMap].filter(([key]) => !currentMap.has(key)).map(([, item]) => item)
  };
}

export function toSarif(findings, lockfilePath) {
  const rules = new Map();
  const results = findings.map((finding) => {
    rules.set(finding.id, { id: finding.id, name: finding.id, shortDescription: { text: finding.summary }, helpUri: `https://osv.dev/vulnerability/${encodeURIComponent(finding.id)}`, properties: { "security-severity": finding.cvssScore == null ? undefined : String(finding.cvssScore) } });
    const severityLevel = finding.severity.toLowerCase();
    return {
      ruleId: finding.id,
      level: severityLevel === "critical" || severityLevel === "high" ? "error" : severityLevel === "moderate" || severityLevel === "medium" ? "warning" : "note",
      message: { text: `${finding.packageName}@${finding.version}: ${finding.summary}` },
      locations: (finding.sourceFiles?.length ? finding.sourceFiles : [lockfilePath]).map((sourcePath) => ({ physicalLocation: { artifactLocation: { uri: sourcePath.replace(/\\/g, "/") } } })),
      partialFingerprints: { "dependency-watch/v1": `${finding.ecosystem}|${finding.packageName.toLowerCase()}|${finding.id}` }
    };
  });
  return { version: "2.1.0", $schema: "https://json.schemastore.org/sarif-2.1.0.json", runs: [{ tool: { driver: { name: "Dependency Watch", informationUri: "https://github.com/", rules: [...rules.values()] } }, results }] };
}

