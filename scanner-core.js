const VERSION_PATTERN = /^[vV]?\d+(?:\.\d+){0,3}(?:[-+.][0-9A-Za-z][0-9A-Za-z.+-]*)?$/;

export const SUPPORTED_LOCKFILE_NAMES = Object.freeze([
  "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "pnpm-lock.yml", "yarn.lock",
  "requirements.txt", "requirements.lock", "requirements.lock.txt", "poetry.lock", "uv.lock", "Pipfile.lock",
  "Cargo.lock", "go.sum", "Gemfile.lock", "composer.lock", "gradle.lockfile", "mix.lock", "pubspec.lock",
  "packages.lock.json", "Package.resolved"
]);
const SUPPORTED_LOCKFILE_SET = new Set(SUPPORTED_LOCKFILE_NAMES.map((name) => name.toLowerCase()));
export const isSupportedLockfile = (name) => SUPPORTED_LOCKFILE_SET.has(String(name).split(/[\\/]/).at(-1).toLowerCase());

export function parseLockfile(fileName, text, manifest = null) {
  const lower = String(fileName).split(/[\\/]/).at(-1).toLowerCase();
  if (lower === "package-lock.json" || lower === "npm-shrinkwrap.json") return parseNpmLock(text, manifest);
  if (lower === "pnpm-lock.yaml" || lower === "pnpm-lock.yml") return parsePnpmLock(text, manifest);
  if (lower === "yarn.lock") return parseYarnLock(text, manifest);
  if (lower === "requirements.lock" || lower === "requirements.lock.txt") return parseRequirements(text, true);
  if (lower === "requirements.txt") return parseRequirements(text);
  if (lower === "poetry.lock" || lower === "uv.lock") return parseTomlLock(text, manifest);
  if (lower === "pipfile.lock") return parsePipfileLock(text);
  if (lower === "cargo.lock") return parseCargoLock(text, manifest);
  if (lower === "go.sum") return parseGoSum(text, manifest);
  if (lower === "gemfile.lock") return parseGemfileLock(text);
  if (lower === "composer.lock") return parseComposerLock(text, manifest);
  if (lower === "gradle.lockfile") return parseGradleLock(text);
  if (lower === "mix.lock") return parseMixLock(text);
  if (lower === "pubspec.lock") return parsePubspecLock(text);
  if (lower === "packages.lock.json") return parseNugetLock(text);
  if (lower === "package.resolved") return parseSwiftResolved(text);
  return { packages: [], skipped: 0, message: `Choose a supported dependency lockfile: ${SUPPORTED_LOCKFILE_NAMES.join(", ")}.` };
}

function parseNpmLock(text, manifest) {
  let lock;
  try { lock = JSON.parse(text); } catch { return failed("That file is not valid JSON."); }
  if (!lock.packages && !lock.dependencies) return failed("This JSON file is not an npm package-lock.json.");
  const direct = directPackages(manifest);
  const packages = new Map(); const skippedReasons = {}; let skipped = 0;
  if (lock.packages) {
    const root = lock.packages[""] || {};
    addManifestPackages(direct, root.dependencies, "production");
    addManifestPackages(direct, root.devDependencies, "development");
    addManifestPackages(direct, root.optionalDependencies, "optional");
    for (const [path, value] of Object.entries(lock.packages)) {
      if (!path || !value?.version) continue;
      if (!isExactVersion(value.version)) { skipped++; markSkipped(skippedReasons, "non_exact_version"); continue; }
      const name = value.name || packageNameFromPath(path);
      if (!name) { skipped++; markSkipped(skippedReasons, "missing_package_name"); continue; }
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
        } else if (value?.version) { skipped++; markSkipped(skippedReasons, "non_exact_version"); }
        walk(value?.dependencies);
      }
    };
    walk(lock.dependencies);
  }
  return parsed(packages, skipped, skippedReasons);
}

function parsePnpmLock(text, manifest) {
  if (!/^lockfileVersion:\s*["']?(?:5|6|9)\./m.test(text)) return failed("Unsupported pnpm lockfile version. Supported versions are 5, 6, and 9.");
  const direct = directPackages(manifest);
  const packages = new Map(); const skippedReasons = {}; let skipped = 0; let inPackages = false; let header = null; let block = [];
  const flush = () => {
    if (!header) return;
    const body = block.join("\n");
    const parsedKey = parsePnpmKey(header);
    const name = (body.match(/^\s{4}name:\s*["']?([^\s"']+)/m) || [])[1] || parsedKey?.name;
    const version = (body.match(/^\s{4}version:\s*["']?([^\s"']+)/m) || [])[1] || parsedKey?.version;
    if (!name) { skipped++; markSkipped(skippedReasons, "missing_package_name"); header = null; block = []; return; }
    if (!version || !isExactVersion(version)) { skipped++; markSkipped(skippedReasons, "missing_or_non_exact_version"); header = null; block = []; return; }
    const directInfo = direct.get(name);
    addPackage(packages, name, version, "npm", directInfo?.direct ?? (direct.size ? false : null), directInfo?.scope || "unknown");
    header = null; block = [];
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^(packages|snapshots):\s*$/.test(line)) { flush(); inPackages = true; continue; }
    if (/^[A-Za-z][A-Za-z0-9_-]*:\s*$/.test(line)) { flush(); inPackages = false; continue; }
    if (!inPackages) continue;
    const match = line.match(/^ {2}(?!\s)["']?(.+?)["']?:\s*$/);
    if (match) { flush(); header = match[1]; block = []; continue; }
    if (header && /^ {4}/.test(line)) block.push(line);
  }
  flush();
  return parsed(packages, skipped, skippedReasons);
}

function parsePnpmKey(key) {
  let value = key.replace(/^\//, "");
  const peerSuffix = value.indexOf("(");
  if (peerSuffix >= 0) value = value.slice(0, peerSuffix);
  const separator = value.lastIndexOf("@");
  if (separator > 0) return { name: value.slice(0, separator), version: value.slice(separator + 1) };
  const legacy = value.match(/^(@[^/]+\/[^/]+|[^/]+)\/(\d[^/]*)$/);
  return legacy ? { name: legacy[1], version: legacy[2] } : null;
}

function parseYarnLock(text, manifest) {
  const direct = directPackages(manifest);
  const packages = new Map(); const skippedReasons = {}; let skipped = 0; let currentNames = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith("#") || line.startsWith("__metadata:") || line.startsWith(" ")) {
      const version = line.match(/^\s+version(?:\s*:\s*|\s+)["']?([^\s"']+)/);
      if (version && currentNames.length) {
        for (const spec of currentNames) {
          const name = packageNameFromSelector(spec);
          if (!name) { skipped++; markSkipped(skippedReasons, "missing_package_name"); continue; }
          if (!isExactVersion(version[1])) { skipped++; markSkipped(skippedReasons, "non_exact_version"); continue; }
          const directInfo = direct.get(name);
          addPackage(packages, name, version[1], "npm", directInfo?.direct ?? (direct.size ? false : null), directInfo?.scope || "unknown");
        }
      }
      continue;
    }
    if (!line.endsWith(":")) continue;
    currentNames = splitYarnSelectors(line.slice(0, -1)).filter((item) => !item.startsWith("__metadata"));
  }
  return parsed(packages, skipped, skippedReasons);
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
  const packages = new Map(); const skippedReasons = {}; let skipped = 0;
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index];
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#") || line.startsWith("-")) continue;
    const match = line.match(/^([A-Za-z0-9_.-]+)(?:\[[^\]]+\])?\s*==\s*([^\s;#]+)/);
    if (!match) { skipped++; markSkipped(skippedReasons, "unsupported_requirement_syntax"); continue; }
    if (!isExactVersion(match[2])) { skipped++; markSkipped(skippedReasons, "non_exact_version"); continue; }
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
  return parsed(packages, skipped, skippedReasons);
}

function parseTomlLock(text, manifest) {
  const direct = directPackages(manifest);
  const packages = new Map(); const skippedReasons = {}; let skipped = 0; let section = null; let name = null; let version = null;
  const flush = () => {
    if (!section) return;
    if (!name) { skipped++; markSkipped(skippedReasons, "missing_package_name"); }
    else if (!version || !isExactVersion(version)) { skipped++; markSkipped(skippedReasons, "missing_or_non_exact_version"); }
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
  return parsed(packages, skipped, skippedReasons);
}

function parsePipfileLock(text) {
  let lock;
  try { lock = JSON.parse(text); } catch { return failed("Pipfile.lock is not valid JSON."); }
  const packages = new Map(); const skippedReasons = {}; let skipped = 0;
  for (const [section, scope] of [["default", "production"], ["develop", "development"]]) {
    for (const [name, value] of Object.entries(lock[section] || {})) {
      const version = String(value?.version || "").replace(/^==/, "");
      if (!isExactVersion(version)) { skipped++; markSkipped(skippedReasons, "non_exact_version"); continue; }
      addPackage(packages, normalizePythonName(name), version, "PyPI", null, scope);
    }
  }
  return parsed(packages, skipped, skippedReasons);
}

function parseCargoLock(text, manifest) {
  const direct = parseCargoDirectDependencies(manifest);
  const packages = new Map(); const skippedReasons = {}; let skipped = 0; let section = false; let current = null;
  const flush = () => {
    if (!current) return;
    if (current.name && current.version && current.source?.startsWith("registry+") && /crates\.io-index|index\.crates\.io/i.test(current.source) && isExactVersion(current.version)) {
      const directInfo = direct.get(current.name);
      addPackage(packages, current.name, current.version, "crates.io", directInfo?.direct ?? (direct.size ? false : null), directInfo?.scope || "unknown");
    } else { skipped++; markSkipped(skippedReasons, current.source?.startsWith("registry+") ? "missing_or_non_exact_version" : "unsupported_source"); }
    current = null;
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^\[\[package\]\]\s*$/.test(line)) { flush(); section = true; current = {}; continue; }
    if (/^\[/.test(line)) { flush(); section = false; continue; }
    if (!section || !current) continue;
    const field = line.match(/^\s*(name|version|source)\s*=\s*["']([^"']+)["']/);
    if (field) current[field[1]] = field[2];
  }
  flush();
  return parsed(packages, skipped, skippedReasons);
}

function parseCargoDirectDependencies(manifest) {
  const direct = new Map();
  if (typeof manifest !== "string") return direct;
  let scope = null; let alias = null;
  for (const line of manifest.split(/\r?\n/)) {
    const section = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (section) {
      const value = section[1];
      scope = /(?:^|\.)dev-dependencies$/.test(value) ? "development" : /(?:^|\.)(?:dependencies|build-dependencies)$/.test(value) ? "production" : null;
      alias = null;
      continue;
    }
    if (!scope || /^\s*#/.test(line)) continue;
    const entry = line.match(/^\s*([A-Za-z0-9_-]+)\s*=/);
    if (entry) {
      alias = entry[1];
      direct.set(alias, { direct: true, scope });
      const packageName = line.match(/\bpackage\s*=\s*["']([^"']+)["']/);
      if (packageName) direct.set(packageName[1], { direct: true, scope });
    } else if (alias) {
      const packageName = line.match(/\bpackage\s*=\s*["']([^"']+)["']/);
      if (packageName) direct.set(packageName[1], { direct: true, scope });
    }
  }
  return direct;
}

function parseGoSum(text, manifest) {
  const direct = parseGoDirectDependencies(manifest);
  const packages = new Map(); const skippedReasons = {}; let skipped = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [module, rawVersion] = line.split(/\s+/);
    if (!module || !rawVersion || rawVersion.endsWith("/go.mod")) continue;
    const name = decodeGoModulePath(module);
    const version = rawVersion;
    if (!isExactVersion(version) || !name) { skipped++; markSkipped(skippedReasons, !name ? "missing_package_name" : "non_exact_version"); continue; }
    const directInfo = direct.get(name);
    addPackage(packages, name, version, "Go", directInfo?.direct ?? (direct.size ? false : null), directInfo?.scope || "unknown");
  }
  return parsed(packages, skipped, skippedReasons);
}

function parseGoDirectDependencies(manifest) {
  const direct = new Map();
  if (typeof manifest !== "string") return direct;
  let inRequireBlock = false;
  for (const raw of manifest.split(/\r?\n/)) {
    const line = raw.replace(/\/\/.*$/, "").trim();
    if (/^require\s*\($/.test(line)) { inRequireBlock = true; continue; }
    if (inRequireBlock && line === ")") { inRequireBlock = false; continue; }
    const entry = line.match(inRequireBlock ? /^([^\s]+)\s+([^\s]+)/ : /^require\s+([^\s]+)\s+([^\s]+)/);
    if (entry) direct.set(decodeGoModulePath(entry[1]), { direct: true, scope: "production" });
  }
  return direct;
}

function decodeGoModulePath(value) { return value.replace(/!([a-z])/g, (_match, letter) => letter.toUpperCase()); }

function parseGemfileLock(text) {
  const direct = new Set(); const found = []; const packages = new Map(); const skippedReasons = {}; let skipped = 0; let hasDirectList = false;
  let source = null; let inSpecs = false; let inDependencies = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^(GEM|GIT|PATH|PLUGIN SOURCE)\s*$/.test(line)) { source = line.trim() === "GEM" ? "rubygems" : "other"; inSpecs = false; inDependencies = false; continue; }
    if (/^DEPENDENCIES:\s*$/.test(line)) { inDependencies = true; inSpecs = false; hasDirectList = true; continue; }
    if (/^[A-Z][A-Z ]+:\s*$/.test(line)) { inDependencies = false; inSpecs = false; continue; }
    if (/^\s{2}specs:\s*$/.test(line)) { inSpecs = true; inDependencies = false; continue; }
    if (inDependencies) {
      const entry = line.match(/^ {2}([A-Za-z0-9_.-]+)(?:\s|\()/);
      if (entry) direct.add(entry[1]);
      continue;
    }
    if (!inSpecs) continue;
    const entry = line.match(/^ {4}([A-Za-z0-9_.-]+) \(([^)]+)\)/);
    if (!entry) continue;
    const [, name, version] = entry;
    if (source !== "rubygems" || !isExactVersion(version)) { skipped++; markSkipped(skippedReasons, source !== "rubygems" ? "unsupported_source" : "non_exact_version"); continue; }
    found.push({ name, version });
  }
  for (const { name, version } of found) addPackage(packages, name, version, "RubyGems", direct.has(name) ? true : (hasDirectList ? false : null), "production");
  return parsed(packages, skipped, skippedReasons);
}

function parseComposerLock(text, manifest) {
  let lock;
  try { lock = JSON.parse(text); } catch { return failed("composer.lock is not valid JSON."); }
  const direct = directPackages(manifest); const packages = new Map(); const skippedReasons = {}; let skipped = 0;
  for (const [key, scope] of [["packages", "production"], ["packages-dev", "development"]]) {
    for (const item of lock[key] || []) {
      if (!item?.name || !isExactVersion(item.version)) { skipped++; markSkipped(skippedReasons, !item?.name ? "missing_package_name" : "non_exact_version"); continue; }
      const directInfo = direct.get(item.name);
      addPackage(packages, item.name, item.version, "Packagist", directInfo?.direct ?? null, directInfo?.scope || scope);
    }
  }
  return parsed(packages, skipped, skippedReasons);
}

function parseGradleLock(text) {
  const packages = new Map(); const skippedReasons = {}; let skipped = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#") || line.trim().startsWith("empty=")) continue;
    const match = line.trim().match(/^([^:\s]+):([^:\s]+):([^=\s]+)=/);
    if (!match || !isExactVersion(match[3])) { skipped++; markSkipped(skippedReasons, !match ? "unsupported_requirement_syntax" : "non_exact_version"); continue; }
    addPackage(packages, `${match[1]}:${match[2]}`, match[3], "Maven", null, "unknown");
  }
  return parsed(packages, skipped, skippedReasons);
}

function parseMixLock(text) {
  const packages = new Map(); const skippedReasons = {}; let skipped = 0;
  const pattern = /["']?([A-Za-z0-9_.-]+)["']?\s*:\s*\{\s*:hex\s*,\s*:([A-Za-z0-9_.-]+)\s*,\s*["']([^"']+)["']/g;
  for (const match of text.matchAll(pattern)) {
    const name = match[2] || match[1]; const version = match[3];
    if (!isExactVersion(version)) { skipped++; markSkipped(skippedReasons, "non_exact_version"); continue; }
    addPackage(packages, name, version, "Hex", null, "unknown");
  }
  return parsed(packages, skipped, skippedReasons);
}

function parsePubspecLock(text) {
  const packages = new Map(); const skippedReasons = {}; let skipped = 0; let inPackages = false; let current = null;
  const flush = () => {
    if (!current) return;
    if (current.source === "hosted" && current.name && current.version && isExactVersion(current.version)) {
      const direct = current.dependency.startsWith("direct") ? true : current.dependency === "transitive" ? false : null;
      const scope = /dev/i.test(current.dependency) ? "development" : direct === true ? "production" : "unknown";
      addPackage(packages, current.name, current.version, "Pub", direct, scope);
    } else if (current.source && current.source !== "sdk") { skipped++; markSkipped(skippedReasons, current.source !== "hosted" ? "unsupported_source" : (!current.name ? "missing_package_name" : "missing_or_non_exact_version")); }
    current = null;
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^packages:\s*$/.test(line)) { flush(); inPackages = true; continue; }
    if (/^[A-Za-z][A-Za-z0-9_-]*:\s*$/.test(line)) { flush(); inPackages = false; continue; }
    if (!inPackages) continue;
    const packageEntry = line.match(/^ {2}([^\s:]+):\s*$/);
    if (packageEntry) { flush(); current = { name: packageEntry[1], source: "", dependency: "", version: "" }; continue; }
    if (!current) continue;
    const field = line.match(/^ {4}(dependency|source|version):\s*["']?([^"']+?)["']?\s*$/);
    if (field) current[field[1]] = field[2].trim();
  }
  flush();
  return parsed(packages, skipped, skippedReasons);
}

function parseNugetLock(text) {
  let lock;
  try { lock = JSON.parse(text); } catch { return failed("packages.lock.json is not valid JSON."); }
  const packages = new Map(); const skippedReasons = {}; let skipped = 0;
  for (const target of Object.values(lock.dependencies || {})) {
    for (const [name, item] of Object.entries(target || {})) {
      const version = String(item?.resolved || "");
      if (!isExactVersion(version)) { skipped++; markSkipped(skippedReasons, "non_exact_version"); continue; }
      addPackage(packages, name, version, "NuGet", /^direct$/i.test(item?.type || "") ? true : false, "unknown");
    }
  }
  return parsed(packages, skipped, skippedReasons);
}

function parseSwiftResolved(text) {
  let lock;
  try { lock = JSON.parse(text); } catch { return failed("Package.resolved is not valid JSON."); }
  const packages = new Map(); const skippedReasons = {}; let skipped = 0;
  for (const item of lock.pins || lock.object?.pins || []) {
    const name = normalizeSwiftUrl(item.location || item.repositoryURL || "");
    const version = item.state?.version || item.state?.branch;
    if (!name || !isExactVersion(version)) { skipped++; markSkipped(skippedReasons, !name ? "missing_package_name" : "non_exact_version"); continue; }
    addPackage(packages, name, version, "SwiftURL", null, "unknown");
  }
  return parsed(packages, skipped, skippedReasons);
}

function normalizeSwiftUrl(value) {
  const source = String(value || "").trim();
  if (!source) return "";
  let normalized = source;
  if (/^[^/]+@[^:]+:/.test(normalized)) normalized = `https://${normalized.replace(/^[^@]+@/, "").replace(":", "/")}`;
  else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(normalized)) normalized = `https://${normalized}`;
  try {
    const url = new URL(normalized);
    return `${url.host}${url.pathname}`.replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase();
  } catch { return ""; }
}

export function directPackages(manifest) {
  const result = new Map();
  if (!manifest || typeof manifest !== "object") return result;
  addManifestPackages(result, manifest.dependencies, "production");
  addManifestPackages(result, manifest.devDependencies, "development");
  addManifestPackages(result, manifest.optionalDependencies, "optional");
  addManifestPackages(result, manifest.require, "production");
  addManifestPackages(result, manifest["require-dev"], "development");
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
function markSkipped(reasons, reason) { reasons[reason] = (reasons[reason] || 0) + 1; }
function parsed(packages, skipped, skippedReasons = {}) { return { packages: [...packages.values()], skipped, skippedReasons }; }
function failed(message) { return { packages: [], skipped: 0, skippedReasons: {}, message }; }
function isExactVersion(value) { return VERSION_PATTERN.test(String(value)); }

export function aggregateParsedFiles(sources) {
  const packages = new Map();
  const files = [];
  let skipped = 0;
  const skippedReasons = {};
  for (const source of sources) {
    const sourcePath = source.path || source.name || "unknown lockfile";
    files.push(sourcePath);
    skipped += source.parsed?.skipped || 0;
    for (const [reason, count] of Object.entries(source.parsed?.skippedReasons || {})) skippedReasons[reason] = (skippedReasons[reason] || 0) + count;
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
  return { packages: [...packages.values()], skipped, skippedReasons, files };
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

