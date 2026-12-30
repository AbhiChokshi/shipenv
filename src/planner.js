'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { sanitizeProfile, isProdProfile } = require('./detector');

function formatTimestamp(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function planBuildCommand(service, rawProfile, opts = {}) {
  const profile = sanitizeProfile(rawProfile);
  if (!profile) {
    throw new Error(`Invalid profile name: "${rawProfile}". Only letters, digits, ., _, and - are allowed.`);
  }
  const isWin = (opts.platform || process.platform) === 'win32';
  const skipTests = Boolean(opts.skipTests);
  const env = {};

  switch (service.type) {
    case 'maven': {
      const cmd = service.hasWrapper ? (isWin ? 'mvnw.cmd' : './mvnw') : 'mvn';
      const args = ['clean', 'package'];
      if (skipTests) args.push('-DskipTests');
      if (service.mavenProfiles && service.mavenProfiles.includes(profile)) {
        args.push(`-P${profile}`);
      }
      args.push(`-Dspring.profiles.active=${profile}`);
      return {
        cmd,
        args,
        env,
        cwd: service.dir,
        outputDir: path.join(service.dir, 'target'),
        artifactExt: [`.${service.packaging || 'jar'}`],
        label: `Maven ${service.packaging.toUpperCase()} (${profile})`,
      };
    }

    case 'gradle': {
      const cmd = service.hasWrapper ? (isWin ? 'gradlew.bat' : './gradlew') : 'gradle';
      const task = service.hasSpringBoot === false
        ? (service.packaging === 'war' ? 'war' : 'jar')
        : (service.packaging === 'war' ? 'bootWar' : 'bootJar');
      const args = ['clean', task, `-Pprofile=${profile}`, `-P${profile}`];
      if (skipTests) args.push('-x', 'test');
      return {
        cmd,
        args,
        env,
        cwd: service.dir,
        outputDir: path.join(service.dir, 'build', 'libs'),
        artifactExt: [`.${service.packaging || 'jar'}`],
        label: `Gradle ${task} (${profile})`,
      };
    }

    case 'vite': {
      const scriptKey = `build:${profile}`;
      const buildScript = (service.scripts && service.scripts.build) || '';
      let cmd = isWin ? 'npm.cmd' : 'npm';
      let args;
      if (service.scripts && service.scripts[scriptKey]) {
        args = ['run', scriptKey];
      } else if (/vite\s+build\s*$/.test(buildScript) || !buildScript.includes('&&')) {
        args = ['run', 'build', '--', '--mode', profile];
      } else {
        // Avoid passing --mode to a trailing non-vite post-build step
        cmd = isWin ? 'npx.cmd' : 'npx';
        args = ['vite', 'build', '--mode', profile];
      }
      return {
        cmd,
        args,
        env: { NODE_ENV: isProdProfile(profile) ? 'production' : profile },
        cwd: service.dir,
        outputDir: path.join(service.dir, 'dist'),
        artifactExt: ['.zip'],
        zipAfter: Boolean(opts.zipFrontend !== false),
        label: `Vite build (${profile})`,
      };
    }

    case 'angular': {
      const args = ['ng', 'build', `--configuration=${profile}`];
      return {
        cmd: isWin ? 'npx.cmd' : 'npx',
        args,
        env,
        cwd: service.dir,
        outputDir: path.join(service.dir, 'dist'),
        artifactExt: ['.zip'],
        zipAfter: Boolean(opts.zipFrontend !== false),
        label: `Angular build (${profile})`,
      };
    }

    case 'nextjs': {
      return {
        cmd: isWin ? 'npm.cmd' : 'npm',
        args: ['run', 'build'],
        env: { NEXT_PUBLIC_ENV: profile, APP_ENV: profile },
        cwd: service.dir,
        outputDir: path.join(service.dir, '.next'),
        artifactExt: ['.zip'],
        zipAfter: Boolean(opts.zipFrontend !== false),
        zipExclude: ['cache'],
        label: `Next.js build (${profile})`,
      };
    }

    case 'react':
    case 'node': {
      const scriptKey = `build:${profile}`;
      const args = (service.scripts && service.scripts[scriptKey]) ? ['run', scriptKey] : ['run', 'build'];
      return {
        cmd: isWin ? 'npm.cmd' : 'npm',
        args,
        env: { NODE_ENV: isProdProfile(profile) ? 'production' : profile, APP_ENV: profile },
        cwd: service.dir,
        outputDir: fs.existsSync(path.join(service.dir, 'dist')) ? path.join(service.dir, 'dist') : path.join(service.dir, 'build'),
        artifactExt: ['.zip'],
        zipAfter: Boolean(opts.zipFrontend !== false),
        label: `${service.framework} build (${profile})`,
      };
    }

    case 'python': {
      return {
        cmd: isWin ? 'python' : 'python3',
        args: ['-m', 'build'],
        env: { APP_ENV: profile },
        cwd: service.dir,
        outputDir: path.join(service.dir, 'dist'),
        artifactExt: ['.whl', '.tar.gz'],
        label: `Python wheel/sdist (${profile})`,
      };
    }

    case 'dotnet': {
      const cfg = isProdProfile(profile) ? 'Release' : 'Debug';
      const outDir = path.join(service.dir, 'publish', profile);
      return {
        cmd: 'dotnet',
        args: ['publish', '-c', cfg, `-p:EnvironmentName=${profile}`, '-o', outDir],
        env: { ASPNETCORE_ENVIRONMENT: profile, DOTNET_ENVIRONMENT: profile },
        cwd: service.dir,
        outputDir: outDir,
        artifactExt: ['.zip'],
        zipAfter: Boolean(opts.zipFrontend !== false),
        label: `.NET publish ${cfg} (${profile})`,
      };
    }

    case 'go': {
      const safeName = String(service.name || 'app').replace(/[^A-Za-z0-9._-]/g, '-');
      const binName = `${safeName}-${profile}${isWin ? '.exe' : ''}`;
      const outDir = path.join(service.dir, 'dist');
      return {
        cmd: 'go',
        args: ['build', '-ldflags', `-X main.env=${profile}`, '-o', path.join(outDir, binName), '.'],
        env: { APP_ENV: profile },
        cwd: service.dir,
        outputDir: outDir,
        artifactExt: [isWin ? '.exe' : ''],
        expectedFile: path.join(outDir, binName),
        label: `Go binary (${profile})`,
      };
    }

    case 'docker':
      return planDockerCommand(service, profile);

    default:
      throw new Error(`Unsupported service type: ${service.type}`);
  }
}

function planDockerCommand(service, rawProfile) {
  const profile = sanitizeProfile(rawProfile);
  if (!profile) throw new Error(`Invalid profile name: "${rawProfile}"`);
  const imgName = String(service.name || 'app').toLowerCase().replace(/[^a-z0-9._-]/g, '-');
  const tag = `${imgName}:${profile}-${String(service.version || 'latest').replace(/[^A-Za-z0-9._-]/g, '-')}`;
  return {
    cmd: 'docker',
    args: [
      'build',
      '--build-arg', `APP_ENV=${profile}`,
      '--build-arg', `SPRING_PROFILES_ACTIVE=${profile}`,
      '-t', tag,
      '.',
    ],
    env: {},
    cwd: service.dir,
    outputDir: service.dir,
    artifactExt: [],
    imageTag: tag,
    label: `Docker ${tag}`,
  };
}

function findLatestArtifacts(outputDir, exts = ['.war', '.jar', '.whl', '.tar.gz', '.zip']) {
  if (!outputDir || !fs.existsSync(outputDir)) return [];
  const entries = fs.readdirSync(outputDir, { withFileTypes: true });
  const files = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    const name = e.name;
    if (/\.original$/i.test(name) || /-plain\.jar$/i.test(name) || /^sources\.jar$/i.test(name)) continue;
    if (exts.length && exts[0] !== '' && !exts.some((ext) => name.toLowerCase().endsWith(ext))) continue;
    const fullPath = path.join(outputDir, name);
    try {
      const st = fs.statSync(fullPath);
      files.push({ name, path: fullPath, size: st.size, mtimeMs: st.mtimeMs });
    } catch {}
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return hash.digest('hex');
}

function stageArtifact(srcPath, destDir, serviceName, profile, version, nowMs = Date.now()) {
  if (!destDir || !fs.existsSync(srcPath)) return null;
  fs.mkdirSync(destDir, { recursive: true });
  const rawName = path.basename(srcPath);
  const extMatch = rawName.match(/(\.tar\.gz|\.[A-Za-z0-9]+)$/);
  const ext = extMatch ? extMatch[1] : '';
  const safeSvc = String(serviceName || 'artifact').replace(/[^A-Za-z0-9._-]/g, '-');
  const safeProf = sanitizeProfile(profile) || 'default';
  const safeVer = String(version || '0.0.0').replace(/[^A-Za-z0-9._-]/g, '-');
  const stagedName = `${safeSvc}-${safeProf}-${safeVer}-${formatTimestamp(nowMs)}${ext}`;
  const destPath = path.join(destDir, stagedName);
  fs.copyFileSync(srcPath, destPath);
  const digest = sha256File(destPath);
  fs.writeFileSync(`${destPath}.sha256`, `${digest}  ${stagedName}\n`, 'utf8');
  return { path: destPath, name: stagedName, sha256: digest, checksumPath: `${destPath}.sha256` };
}

function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${b} B`;
}

module.exports = {
  formatTimestamp,
  planBuildCommand,
  planDockerCommand,
  findLatestArtifacts,
  sha256File,
  stageArtifact,
  formatBytes,
};
