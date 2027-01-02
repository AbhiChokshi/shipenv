import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  sanitizeProfile,
  isProdProfile,
  parsePomMeta,
  parseGradleMeta,
  discoverWorkspaceServices,
} = require('../src/detector.js');
const {
  planBuildCommand,
  planDockerCommand,
  stageArtifact,
  sha256File,
} = require('../src/planner.js');
const {
  scanConfigText,
  diffProfileConfigs,
  inspectArchive,
} = require('../src/guardrails.js');
const {
  applyProfileToProperties,
  applyProfileToYaml,
  prepareBakedProfile,
  restoreBakedProfile,
  verifyEmbeddedActiveProfile,
} = require('../src/baker.js');

test('sanitizeProfile blocks shell injection and isProdProfile matches prod aliases', () => {
  assert.equal(sanitizeProfile('prod'), 'prod');
  assert.equal(sanitizeProfile('qa-2.0_beta'), 'qa-2.0_beta');
  assert.equal(sanitizeProfile('prod; rm -rf /'), '');
  assert.equal(sanitizeProfile('$(whoami)'), '');
  assert.equal(isProdProfile('PROD'), true);
  assert.equal(isProdProfile('production'), true);
  assert.equal(isProdProfile('staging'), false);
});

test('parsePomMeta reads packaging war/jar, version, artifactId, skips <parent>, and ignores commented profiles', () => {
  const xml = `
    <project>
      <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>3.4.0</version>
      </parent>
      <artifactId>billing-api</artifactId>
      <version>2.4.1</version>
      <packaging>war</packaging>
      <!-- <profiles><profile><id>commented-out</id></profile></profiles> -->
      <profiles>
        <profile><id>dev</id></profile>
        <profile><id>prod</id></profile>
      </profiles>
    </project>`;
  const meta = parsePomMeta(xml);
  assert.equal(meta.packaging, 'war');
  assert.equal(meta.artifactId, 'billing-api');
  assert.equal(meta.version, '2.4.1');
  assert.deepEqual(meta.mavenProfiles, ['dev', 'prod']);
});

test('parseGradleMeta detects bootWar/bootJar vs plain war/jar', () => {
  const plainWar = parseGradleMeta("plugins { id 'war' }\nversion = '1.0.0'");
  assert.equal(plainWar.packaging, 'war');
  assert.equal(plainWar.hasSpringBoot, false);
  const bootJar = parseGradleMeta("plugins { id 'org.springframework.boot' }\nversion = '1.0.0'");
  assert.equal(bootJar.packaging, 'jar');
  assert.equal(bootJar.hasSpringBoot, true);
  assert.deepEqual(
    planBuildCommand({ type: 'gradle', dir: '/tmp/x', packaging: 'jar', hasSpringBoot: false, hasWrapper: false }, 'prod', { platform: 'linux' }).args.slice(0, 2),
    ['clean', 'jar'],
  );
  assert.deepEqual(
    planBuildCommand({ type: 'gradle', dir: '/tmp/x', packaging: 'war', hasSpringBoot: true, hasWrapper: false }, 'prod', { platform: 'linux' }).args.slice(0, 2),
    ['clean', 'bootWar'],
  );
  // Vite chained post-build script avoids passing --mode to post-build
  const vChained = planBuildCommand({ type: 'vite', dir: '/tmp/v', scripts: { build: 'vite build && node post.js' } }, 'staging', { platform: 'linux' });
  assert.equal(vChained.cmd, 'npx');
  assert.deepEqual(vChained.args, ['vite', 'build', '--mode', 'staging']);
  // Next.js excludes cache when zipping
  const nx = planBuildCommand({ type: 'nextjs', dir: '/tmp/n' }, 'prod', { platform: 'linux' });
  assert.deepEqual(nx.zipExclude, ['cache']);
});

test('discoverWorkspaceServices detects polyglot microservices and plans safe commands', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shipenv-'));
  try {
    // Spring Boot Maven service
    const api = path.join(tmp, 'api');
    fs.mkdirSync(path.join(api, 'src/main/resources'), { recursive: true });
    fs.writeFileSync(path.join(api, 'pom.xml'), '<project><artifactId>api</artifactId><version>1.2.0</version><packaging>war</packaging><profiles><profile><id>prod</id></profile></profiles></project>');
    fs.writeFileSync(path.join(api, 'mvnw'), '#!/bin/sh\n');
    fs.writeFileSync(path.join(api, 'src/main/resources/application-dev.properties'), 'spring.datasource.url=jdbc:postgresql://localhost:5432/dev\n');
    fs.writeFileSync(path.join(api, 'src/main/resources/application-prod.properties'), 'spring.datasource.url=jdbc:postgresql://db.example.com:5432/prod\n');

    // Vite frontend
    const web = path.join(tmp, 'web');
    fs.mkdirSync(web, { recursive: true });
    fs.writeFileSync(path.join(web, 'package.json'), JSON.stringify({ name: 'web', version: '1.0.0', scripts: { build: 'vite build' }, devDependencies: { vite: '^6.0.0' } }));
    fs.writeFileSync(path.join(web, '.env.staging'), 'VITE_API=https://staging.example.com\n');
    fs.writeFileSync(path.join(web, '.env.prod'), 'VITE_API=https://api.example.com\n');

    // Python worker
    const py = path.join(tmp, 'worker');
    fs.mkdirSync(py, { recursive: true });
    fs.writeFileSync(path.join(py, 'pyproject.toml'), 'name = "worker"\nversion = "0.3.0"\n');

    // .NET service
    const net = path.join(tmp, 'dotnet-svc');
    fs.mkdirSync(net, { recursive: true });
    fs.writeFileSync(path.join(net, 'OrderSvc.csproj'), '<Project><PropertyGroup><Version>3.0.0</Version></PropertyGroup></Project>');
    fs.writeFileSync(path.join(net, 'appsettings.Production.json'), '{"ConnectionStrings":{"Default":"Host=db.prod"}}');

    // Go service
    const goDir = path.join(tmp, 'go-svc');
    fs.mkdirSync(goDir, { recursive: true });
    fs.writeFileSync(path.join(goDir, 'go.mod'), 'module github.com/acme/gateway\n');

    const services = discoverWorkspaceServices(tmp, 2);
    const types = new Set(services.map((s) => s.type));
    assert.ok(types.has('maven'));
    assert.ok(types.has('vite'));
    assert.ok(types.has('python'));
    assert.ok(types.has('dotnet'));
    assert.ok(types.has('go'));

    const maven = services.find((s) => s.type === 'maven');
    const mPlan = planBuildCommand(maven, 'prod', { platform: 'linux', skipTests: true });
    assert.equal(mPlan.cmd, './mvnw');
    assert.ok(mPlan.args.includes('-Pprod'));
    assert.ok(mPlan.args.includes('-DskipTests'));
    assert.ok(mPlan.args.includes('-Dspring.profiles.active=prod'));

    const vite = services.find((s) => s.type === 'vite');
    const vPlan = planBuildCommand(vite, 'staging', { platform: 'linux' });
    assert.deepEqual(vPlan.args, ['run', 'build', '--', '--mode', 'staging']);

    const dPlan = planDockerCommand(maven, 'prod');
    assert.equal(dPlan.cmd, 'docker');
    assert.ok(dPlan.args.includes('api:prod-1.2.0'));

    assert.throws(() => planBuildCommand(maven, 'prod && evil'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('scanConfigText catches prod blockers, redacts secrets, and diffProfileConfigs masks secrets', () => {
  const sample = [
    'spring.datasource.url=jdbc:postgresql://localhost:5432/mydb',
    'spring.h2.console.enabled=true',
    'spring.jpa.show-sql=true',
    'spring.datasource.password=admin',
  ].join('\n');
  const findings = scanConfigText('application-prod.properties', sample, 'prod');
  assert.ok(findings.some((f) => f.ruleId === 'prod-localhost' && f.severity === 'blocker'));
  assert.ok(findings.some((f) => f.ruleId === 'prod-h2-console' && f.severity === 'blocker'));
  assert.ok(findings.some((f) => f.ruleId === 'prod-show-sql' && f.severity === 'warn'));
  const pwFinding = findings.find((f) => f.ruleId === 'weak-password');
  assert.ok(pwFinding && pwFinding.snippet.includes('REDACTED') && !pwFinding.snippet.includes('admin'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shipenv-diff-'));
  try {
    const devF = path.join(tmp, 'application-dev.properties');
    const prodF = path.join(tmp, 'application-prod.properties');
    fs.writeFileSync(devF, 'app.url=http://localhost\napp.secret=devsecret\napp.onlyDev=1\n');
    fs.writeFileSync(prodF, 'app.url=https://prod.example.com\napp.secret=supersecret\n');
    const diff = diffProfileConfigs({ configFiles: { dev: [devF], prod: [prodF] } }, 'dev', 'prod');
    assert.equal(diff.missingInB.length, 1);
    assert.equal(diff.missingInB[0].key, 'app.onlyDev');
    assert.equal(diff.different.length, 1); // secret masked on both sides -> identical mask
    assert.equal(diff.different[0].key, 'app.url');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('inspectArchive inspects embedded WAR config and stageArtifact writes sha256', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shipenv-war-'));
  try {
    const warPath = path.join(tmp, 'app.war');
    execFileSync(process.platform === 'win32' ? 'python' : 'python3', [
      '-c',
      'import sys, zipfile; z=zipfile.ZipFile(sys.argv[1],"w"); z.writestr("WEB-INF/classes/application-prod.properties","db.url=jdbc:postgresql://localhost/oops\\n"); z.close()',
      warPath,
    ]);
    const insp = inspectArchive(warPath, 'prod');
    assert.equal(insp.ok, true);
    assert.equal(insp.hasProfileConfig, true);
    assert.ok(insp.blockers >= 1);

    const staged = stageArtifact(warPath, path.join(tmp, 'releases'), 'demo', 'prod', '1.0.0', Date.UTC(2026, 11, 30, 13, 15));
    assert.ok(fs.existsSync(staged.path));
    assert.ok(fs.existsSync(staged.checksumPath));
    assert.equal(sha256File(staged.path), staged.sha256);
    assert.ok(staged.name.startsWith('demo-prod-1.0.0-'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('baker temporarily bakes spring.profiles.active for properties & yaml, verifies archive, and restores exact bytes', () => {
  const props = 'spring.profiles.active=dev\n# spring.profiles.active=staging\nserver.port=8080\n';
  const bakedProps = applyProfileToProperties(props, 'staging');
  assert.ok(bakedProps.startsWith('spring.profiles.active=staging\n'));
  assert.ok(bakedProps.includes('# spring.profiles.active=staging'));
  assert.ok(bakedProps.includes('server.port=8080'));

  const yml = 'spring:\n  profiles:\n    active: dev\nserver:\n  port: 8080\n';
  const bakedYml = applyProfileToYaml(yml, 'prod');
  assert.ok(bakedYml.includes('    active: prod'));
  assert.ok(bakedYml.includes('port: 8080'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shipenv-bake-'));
  try {
    const resDir = path.join(tmp, 'src/main/resources');
    fs.mkdirSync(resDir, { recursive: true });
    const appProps = path.join(resDir, 'application.properties');
    fs.writeFileSync(appProps, props, 'utf8');
    const svc = { type: 'maven', dir: tmp, configFiles: { __base__: [appProps] } };

    const rec = prepareBakedProfile(svc, 'qa');
    assert.equal(rec.changed, true);
    assert.ok(fs.readFileSync(appProps, 'utf8').startsWith('spring.profiles.active=qa\n'));

    const restored = restoreBakedProfile(rec);
    assert.equal(restored, true);
    assert.equal(fs.readFileSync(appProps, 'utf8'), props);

    const verOk = verifyEmbeddedActiveProfile([{ name: 'WEB-INF/classes/application.properties', content: bakedProps }], 'staging');
    assert.equal(verOk.verified, true);
    assert.equal(verOk.foundProfile, 'staging');
    const verBad = verifyEmbeddedActiveProfile([{ name: 'WEB-INF/classes/application.properties', content: props }], 'staging');
    assert.equal(verBad.verified, false);
    assert.equal(verBad.foundProfile, 'dev');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('deps detects missing mvn/java across apt/brew/winget, handles wrapper +x bit, and deduplicates apt update', () => {
  const { detectPackageManager, checkServiceDependencies, combineInstallCommands } = require('../src/deps.js');

  const aptPm = detectPackageManager({ platform: 'linux', commandExists: (c) => c === 'apt-get' });
  assert.equal(aptPm.id, 'apt');
  const brewPm = detectPackageManager({ platform: 'darwin', commandExists: (c) => c === 'brew' });
  assert.equal(brewPm.id, 'brew');
  assert.equal(brewPm.requiresSudo, false);
  const winPm = detectPackageManager({ platform: 'win32', commandExists: (c) => c === 'winget' });
  assert.equal(winPm.id, 'winget');
  assert.equal(winPm.requiresSudo, false);

  const springNoWrapper = [{ name: 'api', type: 'maven', dir: '/tmp/api', hasWrapper: false }];
  const resUbuntu = checkServiceDependencies(springNoWrapper, {
    platform: 'linux',
    commandExists: (c) => c === 'apt-get', // neither java nor mvn installed
  });
  assert.equal(resUbuntu.missing.length, 2);
  const combined = combineInstallCommands(resUbuntu.missing, resUbuntu.pkgMgr);
  assert.ok(combined.includes('apt-get install -y default-jdk maven') || combined.includes('maven default-jdk'));
  assert.equal((combined.match(/apt-get update/g) || []).length, 1);

  const resWin = checkServiceDependencies([{ name: 'api', type: 'maven', dir: 'C:\\api', hasWrapper: false }], {
    platform: 'win32',
    commandExists: (c) => c === 'winget' || c === 'java',
  });
  assert.equal(resWin.missing.length, 1);
  assert.equal(resWin.missing[0].toolId, 'mvn');
  assert.ok(resWin.missing[0].command.includes('Apache.Maven'));
  assert.equal(resWin.missing[0].requiresSudo, false);

  const resMac = checkServiceDependencies([{ name: 'web', type: 'go', dir: '/tmp/web' }], {
    platform: 'darwin',
    commandExists: (c) => c === 'brew',
  });
  assert.equal(resMac.missing.length, 1);
  assert.equal(resMac.missing[0].command, 'brew install go');

  const resPy = checkServiceDependencies([{ name: 'worker', type: 'python', dir: '/tmp/w' }], {
    platform: 'linux',
    commandExists: (c) => c === 'python3' || c === 'apt-get',
    pythonHasBuild: () => false,
  });
  assert.equal(resPy.missing.length, 1);
  assert.equal(resPy.missing[0].toolId, 'py-build');
  assert.ok(resPy.missing[0].command.includes('pip install --user build'));

  // Non-executable ./mvnw detected on Linux
  if (process.platform !== 'win32') {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shipenv-wrap-'));
    try {
      const mvnw = path.join(tmp, 'mvnw');
      fs.writeFileSync(mvnw, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
      const resWrap = checkServiceDependencies([{ name: 'api', type: 'maven', dir: tmp, hasWrapper: true }], {
        platform: 'linux',
        commandExists: () => true,
      });
      assert.equal(resWrap.missing.length, 1);
      assert.equal(resWrap.missing[0].toolId, 'mvnw-exec');
      assert.ok(resWrap.missing[0].command.includes('chmod +x'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('loadRepoConfig validates keys, sanitizes profiles, and flags bad JSON', () => {
  const { loadRepoConfig } = require('../src/detector.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shipenv-cfg-'));
  try {
    fs.writeFileSync(path.join(tmp, 'shipenv.config.json'), JSON.stringify({ profiles: ['dev', 'prod;rm -rf /'], unknownKey: true }));
    const cfg = loadRepoConfig(tmp);
    assert.deepEqual(cfg.profiles, ['dev']);
    assert.equal(cfg._warnings.length, 2);

    fs.writeFileSync(path.join(tmp, 'shipenv.config.json'), '{bad json');
    const bad = loadRepoConfig(tmp);
    assert.ok(bad._warnings[0].includes('Invalid JSON'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
