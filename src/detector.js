'use strict';

const fs = require('fs');
const path = require('path');

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'target', 'build', 'dist', 'out', '.next', '.nuxt',
  '.angular', '.venv', 'venv', '__pycache__', '.gradle', '.idea', '.vscode', 'releases', 'bin', 'obj',
]);

const PROFILE_RE = /^[A-Za-z0-9._-]+$/;

function safeRead(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function listDirSafe(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function sanitizeProfile(raw) {
  const clean = String(raw || '').trim();
  return PROFILE_RE.test(clean) ? clean : '';
}

function isProdProfile(profile) {
  return /^(prod|production|live|prd|release)$/i.test(String(profile || '').trim());
}

function dedupeSorted(list) {
  const seen = new Map();
  for (const item of list) {
    const clean = sanitizeProfile(item);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) seen.set(key, clean);
  }
  const order = (p) => {
    const k = p.toLowerCase();
    if (k === 'local' || k === 'dev' || k === 'development') return 1;
    if (k === 'test' || k === 'testing' || k === 'qa') return 2;
    if (k === 'uat' || k === 'stage' || k === 'staging') return 3;
    if (k === 'prod' || k === 'production' || k === 'live' || k === 'prd') return 4;
    return 5;
  };
  return [...seen.values()].sort((a, b) => order(a) - order(b) || a.localeCompare(b));
}

function parsePomMeta(xml) {
  // Strip XML comments and <parent> block so parent's artifactId/version aren't picked up
  const clean = String(xml || '').replace(/<!--[\s\S]*?-->/g, '');
  const withoutParent = clean.replace(/<parent\b[^>]*>[\s\S]*?<\/parent>/gi, '');
  // Extract top-level packaging/artifactId/version before <dependencies>/<build>/<profiles>/<modules>
  const headerPart = withoutParent.split(/<(?:dependencies|build|profiles|modules|properties)\b/)[0] || withoutParent;
  const packMatch = headerPart.match(/<packaging>\s*([a-zA-Z0-9_-]+)\s*<\/packaging>/i);
  const packaging = packMatch ? packMatch[1].toLowerCase() : 'jar';

  const idMatch = headerPart.match(/<artifactId>\s*([^<\s]+)\s*<\/artifactId>/);
  const verMatch = headerPart.match(/<version>\s*([^<\s]+)\s*<\/version>/);

  const profiles = [];
  const profBlock = clean.match(/<profiles>([\s\S]*?)<\/profiles>/i);
  if (profBlock) {
    const idRe = /<profile\b[^>]*>[\s\S]*?<id>\s*([^<\s]+)\s*<\/id>[\s\S]*?<\/profile>/gi;
    let m;
    while ((m = idRe.exec(profBlock[1])) !== null) {
      if (sanitizeProfile(m[1])) profiles.push(m[1].trim());
    }
  }
  return {
    packaging,
    artifactId: idMatch ? idMatch[1] : '',
    version: verMatch ? verMatch[1] : '',
    mavenProfiles: dedupeSorted(profiles),
  };
}

function parseGradleMeta(text) {
  const clean = String(text || '');
  const hasWar = /\b(?:id\s*\(?\s*['"]war['"]|apply\s+plugin\s*:?\s*['"]war['"]|bootWar\b)/.test(clean);
  const hasSpringBoot = /org\.springframework\.boot|\bbootJar\b|\bbootWar\b/.test(clean);
  const verMatch = clean.match(/^\s*version\s*=\s*['"]([^'"]+)['"]/m);
  return {
    packaging: hasWar ? 'war' : 'jar',
    hasSpringBoot,
    version: verMatch ? verMatch[1] : '',
  };
}

function scanSpringProfiles(serviceDir) {
  const resDir = path.join(serviceDir, 'src', 'main', 'resources');
  const profiles = [];
  const configFiles = {};
  for (const entry of listDirSafe(resDir)) {
    if (!entry.isFile()) continue;
    const baseMatch = entry.name.match(/^application\.(properties|ya?ml)$/i);
    if (baseMatch) {
      configFiles.__base__ = configFiles.__base__ || [];
      configFiles.__base__.push(path.join(resDir, entry.name));
      continue;
    }
    const m = entry.name.match(/^application-([A-Za-z0-9._-]+)\.(properties|ya?ml)$/i);
    if (m) {
      profiles.push(m[1]);
      configFiles[m[1]] = configFiles[m[1]] || [];
      configFiles[m[1]].push(path.join(resDir, entry.name));
    }
  }
  return { profiles: dedupeSorted(profiles), configFiles };
}

function scanEnvFiles(serviceDir) {
  const profiles = [];
  const configFiles = {};
  for (const entry of listDirSafe(serviceDir)) {
    if (!entry.isFile()) continue;
    if (entry.name === '.env') {
      configFiles.__base__ = configFiles.__base__ || [];
      configFiles.__base__.push(path.join(serviceDir, entry.name));
      continue;
    }
    const m = entry.name.match(/^\.env\.([A-Za-z0-9._-]+)$/);
    if (!m) continue;
    const env = m[1];
    if (/^(example|sample|template|dist)$/i.test(env)) continue;
    profiles.push(env);
    configFiles[env] = configFiles[env] || [];
    configFiles[env].push(path.join(serviceDir, entry.name));
  }
  return { profiles: dedupeSorted(profiles), configFiles };
}

function scanAngularConfigs(serviceDir) {
  const file = path.join(serviceDir, 'angular.json');
  if (!fs.existsSync(file)) return [];
  try {
    const json = JSON.parse(safeRead(file));
    const projs = Object.values(json.projects || {});
    const found = [];
    for (const p of projs) {
      const cfgs = p && p.architect && p.architect.build && p.architect.build.configurations;
      if (cfgs) found.push(...Object.keys(cfgs));
    }
    return dedupeSorted(found);
  } catch {
    return [];
  }
}

function scanDotnetConfigs(serviceDir) {
  const profiles = [];
  const configFiles = {};
  for (const entry of listDirSafe(serviceDir)) {
    if (!entry.isFile()) continue;
    if (/^appsettings\.json$/i.test(entry.name)) {
      configFiles.__base__ = configFiles.__base__ || [];
      configFiles.__base__.push(path.join(serviceDir, entry.name));
      continue;
    }
    const m = entry.name.match(/^appsettings\.([A-Za-z0-9._-]+)\.json$/i);
    if (m) {
      profiles.push(m[1]);
      configFiles[m[1]] = configFiles[m[1]] || [];
      configFiles[m[1]].push(path.join(serviceDir, entry.name));
    }
  }
  return { profiles: dedupeSorted(profiles), configFiles };
}

function detectServiceInDir(dir, workspaceRoot) {
  const entries = listDirSafe(dir);
  const fileNames = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));
  const hasDocker = fileNames.has('Dockerfile') || fileNames.has('dockerfile');
  const relPath = path.relative(workspaceRoot, dir) || '.';
  const baseName = path.basename(dir);

  const envScan = scanEnvFiles(dir);
  const services = [];

  // 1. Maven (Spring Boot / Java)
  if (fileNames.has('pom.xml')) {
    const pom = parsePomMeta(safeRead(path.join(dir, 'pom.xml')));
    const spring = scanSpringProfiles(dir);
    const hasWrapper = fileNames.has('mvnw') || fileNames.has('mvnw.cmd');
    const allProfiles = dedupeSorted([...spring.profiles, ...pom.mavenProfiles]);
    // Avoid creating a bogus empty service for pure parent aggregator POMs without resources unless it has profiles
    if (pom.packaging !== 'pom' || allProfiles.length > 0) {
      services.push({
        id: `maven:${relPath}`,
        name: pom.artifactId || baseName,
        dir,
        relPath,
        type: 'maven',
        framework: 'Spring Boot / Maven',
        packaging: pom.packaging,
        version: pom.version || '0.0.0',
        hasWrapper,
        hasDocker,
        mavenProfiles: pom.mavenProfiles,
        profiles: allProfiles.length ? allProfiles : ['dev', 'prod'],
        configFiles: spring.configFiles,
      });
    }
  }

  // 2. Gradle (Spring Boot / Java)
  if (fileNames.has('build.gradle') || fileNames.has('build.gradle.kts')) {
    const gradleFile = fileNames.has('build.gradle') ? 'build.gradle' : 'build.gradle.kts';
    const meta = parseGradleMeta(safeRead(path.join(dir, gradleFile)));
    const spring = scanSpringProfiles(dir);
    const hasWrapper = fileNames.has('gradlew') || fileNames.has('gradlew.bat');
    services.push({
      id: `gradle:${relPath}`,
      name: baseName,
      dir,
      relPath,
      type: 'gradle',
      framework: 'Spring Boot / Gradle',
      packaging: meta.packaging,
      hasSpringBoot: meta.hasSpringBoot,
      version: meta.version || '0.0.0',
      hasWrapper,
      hasDocker,
      mavenProfiles: [],
      profiles: spring.profiles.length ? spring.profiles : ['dev', 'prod'],
      configFiles: spring.configFiles,
    });
  }

  // 3. Frontend / Node (Vite / Angular / Next.js / React)
  if (fileNames.has('package.json')) {
    try {
      const pkg = JSON.parse(safeRead(path.join(dir, 'package.json')));
      const scripts = pkg.scripts || {};
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const isVsCodeExt = Boolean(pkg.engines && pkg.engines.vscode);
      const hasBuildScript = typeof scripts.build === 'string' || Object.keys(scripts).some((k) => k.startsWith('build:'));
      if (hasBuildScript && !isVsCodeExt) {
        let subType = 'node';
        let framework = 'Node / JS';
        if (fileNames.has('angular.json') || deps['@angular/core']) { subType = 'angular'; framework = 'Angular'; }
        else if (deps.next || [...fileNames].some((f) => /^next\.config\./.test(f))) { subType = 'nextjs'; framework = 'Next.js'; }
        else if (deps.vite || [...fileNames].some((f) => /^vite\.config\./.test(f))) { subType = 'vite'; framework = 'Vite'; }
        else if (deps.react) { subType = 'react'; framework = 'React'; }

        const scriptProfiles = Object.keys(scripts)
          .filter((k) => k.startsWith('build:'))
          .map((k) => k.slice('build:'.length));
        const ngProfiles = subType === 'angular' ? scanAngularConfigs(dir) : [];
        const allProfiles = dedupeSorted([...envScan.profiles, ...scriptProfiles, ...ngProfiles]);
        services.push({
          id: `${subType}:${relPath}`,
          name: pkg.name || baseName,
          dir,
          relPath,
          type: subType,
          framework,
          packaging: 'zip',
          version: pkg.version || '0.0.0',
          scripts,
          hasDocker,
          profiles: allProfiles.length ? allProfiles : ['development', 'production'],
          configFiles: envScan.configFiles,
        });
      }
    } catch {}
  }

  // 4. Python (pyproject.toml / setup.py)
  if (fileNames.has('pyproject.toml') || fileNames.has('setup.py')) {
    const pyText = safeRead(path.join(dir, 'pyproject.toml'));
    const nameMatch = pyText.match(/^\s*name\s*=\s*['"]([^'"]+)['"]/m);
    const verMatch = pyText.match(/^\s*version\s*=\s*['"]([^'"]+)['"]/m);
    services.push({
      id: `python:${relPath}`,
      name: (nameMatch && nameMatch[1]) || baseName,
      dir,
      relPath,
      type: 'python',
      framework: 'Python',
      packaging: 'whl',
      version: (verMatch && verMatch[1]) || '0.0.0',
      hasDocker,
      profiles: envScan.profiles.length ? envScan.profiles : ['dev', 'prod'],
      configFiles: envScan.configFiles,
    });
  }

  // 5. .NET (*.csproj)
  const csproj = [...fileNames].find((f) => /\.csproj$/i.test(f));
  if (csproj) {
    const dotnet = scanDotnetConfigs(dir);
    const csText = safeRead(path.join(dir, csproj));
    const verMatch = csText.match(/<Version>\s*([^<\s]+)\s*<\/Version>/i);
    services.push({
      id: `dotnet:${relPath}`,
      name: path.basename(csproj, '.csproj'),
      dir,
      relPath,
      type: 'dotnet',
      framework: '.NET',
      packaging: 'publish',
      version: (verMatch && verMatch[1]) || '0.0.0',
      hasDocker,
      profiles: dotnet.profiles.length ? dotnet.profiles : ['Development', 'Production'],
      configFiles: dotnet.configFiles,
    });
  }

  // 6. Go (go.mod)
  if (fileNames.has('go.mod')) {
    const modText = safeRead(path.join(dir, 'go.mod'));
    const m = modText.match(/^module\s+(\S+)/m);
    services.push({
      id: `go:${relPath}`,
      name: m ? path.basename(m[1]) : baseName,
      dir,
      relPath,
      type: 'go',
      framework: 'Go',
      packaging: 'bin',
      version: '0.0.0',
      hasDocker,
      profiles: envScan.profiles.length ? envScan.profiles : ['dev', 'prod'],
      configFiles: envScan.configFiles,
    });
  }

  // 7. Standalone Dockerfile (only if no other adapter matched this dir)
  if (hasDocker && services.length === 0) {
    services.push({
      id: `docker:${relPath}`,
      name: baseName,
      dir,
      relPath,
      type: 'docker',
      framework: 'Docker',
      packaging: 'image',
      version: 'latest',
      hasDocker: true,
      profiles: envScan.profiles.length ? envScan.profiles : ['dev', 'prod'],
      configFiles: envScan.configFiles,
    });
  }

  return services;
}

function discoverWorkspaceServices(workspaceRoot, maxDepth = 2) {
  const results = [];
  const walk = (dir, depth) => {
    const found = detectServiceInDir(dir, workspaceRoot);
    results.push(...found);
    if (depth >= maxDepth) return;
    for (const entry of listDirSafe(dir)) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      walk(path.join(dir, entry.name), depth + 1);
    }
  };
  if (workspaceRoot && fs.existsSync(workspaceRoot)) {
    walk(workspaceRoot, 0);
  }
  return results;
}

function loadRepoConfig(workspaceRoot) {
  const file = path.join(workspaceRoot, 'shipenv.config.json');
  if (!fs.existsSync(file)) return null;
  try {
    const raw = JSON.parse(safeRead(file));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const warnings = [];
    const allowedKeys = new Set(['profiles', 'outputDir', 'defaultProfile', 'skipTestsOnBuild', 'zipFrontend', 'bakeSpringProfile']);
    for (const k of Object.keys(raw)) {
      if (!allowedKeys.has(k)) warnings.push(`Unknown config key "${k}"`);
    }
    if (Array.isArray(raw.profiles)) {
      raw.profiles = raw.profiles.map((p) => {
        const clean = sanitizeProfile(p);
        if (!clean) warnings.push(`Ignored invalid profile name "${p}"`);
        return clean;
      }).filter(Boolean);
    }
    return { ...raw, _warnings: warnings };
  } catch (err) {
    return { _warnings: [`Invalid JSON in shipenv.config.json: ${err.message}`] };
  }
}

module.exports = {
  sanitizeProfile,
  isProdProfile,
  parsePomMeta,
  parseGradleMeta,
  discoverWorkspaceServices,
  detectServiceInDir,
  loadRepoConfig,
};
