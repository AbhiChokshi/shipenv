'use strict';

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const {
  discoverWorkspaceServices,
  loadRepoConfig,
  isProdProfile,
} = require('./src/detector');
const {
  planBuildCommand,
  planDockerCommand,
  findLatestArtifacts,
  sha256File,
  stageArtifact,
  formatBytes,
  formatTimestamp,
} = require('./src/planner');
const {
  scanServiceConfigs,
  diffProfileConfigs,
  inspectArchive,
} = require('./src/guardrails');
const {
  prepareBakedProfile,
  restoreBakedProfile,
  verifyEmbeddedActiveProfile,
} = require('./src/baker');
const {
  checkServiceDependencies,
  combineInstallCommands,
} = require('./src/deps');

const SPONSOR_URL = 'https://github.com/sponsors/AbhiChokshi';
const STATE_PROFILES = 'shipEnv.activeProfiles';
const STATE_ACTIVE_SERVICE = 'shipEnv.activeServiceId';
const STATE_HISTORY = 'shipEnv.buildHistory';
const STATE_PENDING_RESTORE = 'shipEnv.pendingBakeRestore';

class ShipEnvNode extends vscode.TreeItem {
  constructor(label, collapsible = vscode.TreeItemCollapsibleState.None, opts = {}) {
    super(label, collapsible);
    this.kind = opts.kind || 'info';
    this.payload = opts.payload || null;
    if (opts.description !== undefined) this.description = opts.description;
    if (opts.tooltip !== undefined) this.tooltip = opts.tooltip;
    if (opts.icon) this.iconPath = new vscode.ThemeIcon(opts.icon, opts.color);
    if (opts.contextValue) this.contextValue = opts.contextValue;
    if (opts.command) this.command = opts.command;
  }
}

class ShipEnvController {
  constructor(context) {
    this.context = context;
    this.services = [];
    this.activeProfiles = context.globalState.get(STATE_PROFILES, {});
    this.activeServiceId = context.globalState.get(STATE_ACTIVE_SERVICE, '');
    this.history = context.globalState.get(STATE_HISTORY, []);
    this.output = vscode.window.createOutputChannel('ShipEnv');
    this.promptedDepKeys = new Set();
    this.onDidChangeEmitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.onDidChangeEmitter.event;

    this.profileBar = vscode.window.createStatusBarItem('shipenv.profile', vscode.StatusBarAlignment.Left, 12.1);
    this.profileBar.name = 'ShipEnv: Active Profile';
    this.profileBar.command = 'shipEnv.switchProfile';

    this.buildBar = vscode.window.createStatusBarItem('shipenv.build', vscode.StatusBarAlignment.Left, 12.0);
    this.buildBar.name = 'ShipEnv: Build Artifact';
    this.buildBar.command = 'shipEnv.buildArtifact';

    this.outputBar = vscode.window.createStatusBarItem('shipenv.output', vscode.StatusBarAlignment.Left, 11.9);
    this.outputBar.name = 'ShipEnv: Show Artifact in Folder';
    this.outputBar.command = 'shipEnv.openOutput';

    context.subscriptions.push(this.profileBar, this.buildBar, this.outputBar, this.output, this.onDidChangeEmitter);
    this.recoverPendingBake();
    this.scanWorkspace();
  }

  recoverPendingBake() {
    const pending = this.context.globalState.get(STATE_PENDING_RESTORE, null);
    if (pending && pending.changed) {
      restoreBakedProfile(pending);
      this.context.globalState.update(STATE_PENDING_RESTORE, null);
      this.output.appendLine(`Recovered original config after interrupted build: ${pending.filePath}`);
    }
  }

  getConfig() {
    const cfg = vscode.workspace.getConfiguration('shipEnv');
    return {
      uiMode: cfg.get('uiMode', 'full'),
      outputDir: String(cfg.get('outputDir', '') || '').trim(),
      zipFrontend: Boolean(cfg.get('zipFrontend', true)),
      guardrailBeforeProd: Boolean(cfg.get('guardrailBeforeProd', true)),
      skipTestsOnBuild: Boolean(cfg.get('skipTestsOnBuild', false)),
      bakeSpringProfile: Boolean(cfg.get('bakeSpringProfile', true)),
      checkDependenciesOnLoad: Boolean(cfg.get('checkDependenciesOnLoad', true)),
    };
  }

  getWorkspaceRoot() {
    const f = vscode.workspace.workspaceFolders;
    return f && f[0] ? f[0].uri.fsPath : '';
  }

  scanWorkspace() {
    const root = this.getWorkspaceRoot();
    this.services = [];
    if (root) {
      const repoCfg = loadRepoConfig(root);
      this.services = discoverWorkspaceServices(root, 2);
      if (repoCfg && Array.isArray(repoCfg._warnings) && repoCfg._warnings.length) {
        this.output.appendLine(`shipenv.config.json warning(s): ${repoCfg._warnings.join('; ')}`);
      }
      if (repoCfg && Array.isArray(repoCfg.profiles) && repoCfg.profiles.length) {
        for (const s of this.services) {
          s.profiles = [...new Set([...repoCfg.profiles, ...s.profiles])];
        }
      }
    }
    if (!this.services.some((s) => s.id === this.activeServiceId)) {
      this.activeServiceId = this.services[0] ? this.services[0].id : '';
    }
    this.updateStatusBar();
    this.onDidChangeEmitter.fire(undefined);
    if (this.services.length && this.getConfig().checkDependenciesOnLoad) {
      this.checkDependencies(this.services, { prompt: true, onLoad: true });
    }
  }

  async checkDependencies(services = this.services, opts = {}) {
    if (!services || !services.length) {
      if (!opts.onLoad) vscode.window.showInformationMessage('ShipEnv: No buildable services detected to check.');
      return { ok: true, missing: [] };
    }
    const report = checkServiceDependencies(services, { mode: opts.mode || 'artifact' });
    if (!report.missing.length) {
      if (!opts.onLoad) {
        vscode.window.showInformationMessage(`ShipEnv: All required build tools are installed (${report.pkgMgr.label}).`);
      }
      return { ok: true, missing: [] };
    }

    const depKey = report.missing.map((m) => m.toolId).sort().join(',');
    if (opts.onLoad && this.promptedDepKeys.has(depKey)) {
      return { ok: false, missing: report.missing, pkgMgr: report.pkgMgr };
    }
    if (opts.onLoad) this.promptedDepKeys.add(depKey);

    const names = report.missing.map((m) => m.displayName).join(', ');
    const combined = combineInstallCommands(report.missing, report.pkgMgr);
    const hasCmd = Boolean(combined);
    const sudoNote = report.missing.some((m) => m.requiresSudo)
      ? ' The terminal will prompt for your sudo password.'
      : '';
    const msg = opts.onLoad
      ? `ShipEnv: Missing required build tool(s) for this project: ${names}.${sudoNote}`
      : `ShipEnv cannot build yet — missing required tool(s): ${names}.${sudoNote}`;

    if (!opts.prompt) return { ok: false, missing: report.missing, pkgMgr: report.pkgMgr };

    const actions = hasCmd
      ? ['Install in Terminal', 'Copy Command', 'Not Now']
      : ['Open Download Page', 'Not Now'];
    const choice = opts.modal
      ? await vscode.window.showWarningMessage(msg, { modal: true }, ...actions)
      : await vscode.window.showWarningMessage(msg, ...actions);

    if (choice === 'Install in Terminal' && hasCmd) {
      const term = vscode.window.createTerminal({ name: 'ShipEnv Setup' });
      term.show(true);
      if (report.pkgMgr.id === 'apt' && report.missing.length > 1) {
        term.sendText(combined, true);
      } else {
        for (const item of report.missing) {
          if (item.command) term.sendText(item.command, true);
        }
      }
      this.output.appendLine(`Launched ShipEnv Setup terminal for: ${names}`);
      vscode.window.showInformationMessage('ShipEnv: Finish the install in the "ShipEnv Setup" terminal (enter password if prompted), then click Build again.');
    } else if (choice === 'Copy Command' && hasCmd) {
      await vscode.env.clipboard.writeText(combined);
      vscode.window.showInformationMessage(`ShipEnv: Copied install command (${report.pkgMgr.label}).`);
    } else if (choice === 'Open Download Page') {
      const firstUrl = report.missing.find((m) => m.url);
      if (firstUrl) await vscode.env.openExternal(vscode.Uri.parse(firstUrl.url));
    }
    return { ok: false, missing: report.missing, pkgMgr: report.pkgMgr };
  }

  getActiveService() {
    return this.services.find((s) => s.id === this.activeServiceId) || this.services[0] || null;
  }

  getActiveProfile(service) {
    if (!service) return '';
    const saved = this.activeProfiles[service.id];
    if (saved && service.profiles.includes(saved)) return saved;
    return service.profiles[0] || 'dev';
  }

  async setActiveProfile(service, profile) {
    if (!service || !profile) return;
    this.activeProfiles[service.id] = profile;
    this.activeServiceId = service.id;
    await this.context.globalState.update(STATE_PROFILES, this.activeProfiles);
    await this.context.globalState.update(STATE_ACTIVE_SERVICE, this.activeServiceId);
    this.updateStatusBar();
    this.onDidChangeEmitter.fire(undefined);
    vscode.window.setStatusBarMessage(`ShipEnv: ${service.name} → ${profile.toUpperCase()}`, 3000);
  }

  updateStatusBar() {
    const { uiMode } = this.getConfig();
    const svc = this.getActiveService();
    if (!svc) {
      this.profileBar.text = '$(layers) ShipEnv';
      this.profileBar.tooltip = 'No buildable service detected in this workspace. Click to rescan or configure.';
      this.profileBar.backgroundColor = undefined;
      this.profileBar.show();
      this.buildBar.hide();
      this.outputBar.hide();
      return;
    }

    const prof = this.getActiveProfile(svc);
    const prod = isProdProfile(prof);
    this.profileBar.text = `${prod ? '$(warning)' : '$(layers)'} ShipEnv: ${prof.toUpperCase()} ▾`;
    this.profileBar.backgroundColor = prod
      ? new vscode.ThemeColor('statusBarItem.warningBackground')
      : undefined;
    this.profileBar.tooltip = new vscode.MarkdownString(
      `**ShipEnv** — **${svc.name}** (${svc.framework})\n\n`
      + `- Active Profile: **${prof}**${prod ? ' *(Production)*' : ''}\n`
      + `- Output: **.${svc.packaging}**\n`
      + `- Bake Spring Profile: **${this.getConfig().bakeSpringProfile ? 'On' : 'Off'}**\n`
      + `- UI Mode: \`${uiMode}\`\n\nClick to switch profile.`,
    );
    this.profileBar.show();

    if (uiMode === 'full' || uiMode === 'minimal') {
      this.buildBar.text = `$(package) Build .${svc.packaging}`;
      this.buildBar.tooltip = new vscode.MarkdownString(
        `**ShipEnv** — Package **${svc.name}** with profile **${prof}**\n\n`
        + (svc.type === 'maven' || svc.type === 'gradle'
          ? `Temporarily bakes \`spring.profiles.active=${prof}\` into the packaged \`.${svc.packaging}\` and restores your source file immediately after.`
          : `Runs the **${svc.framework}** build for \`${prof}\`.`),
      );
      this.buildBar.backgroundColor = prod
        ? new vscode.ThemeColor('statusBarItem.warningBackground')
        : undefined;
      this.buildBar.show();
      this.outputBar.text = '$(folder-opened)';
      const last = this.history.find((h) => h.ok && h.path && fs.existsSync(h.path));
      this.outputBar.tooltip = last
        ? `ShipEnv — Show in folder: ${last.artifact}`
        : `ShipEnv — Open build output folder for ${svc.name}`;
      this.outputBar.backgroundColor = prod
        ? new vscode.ThemeColor('statusBarItem.warningBackground')
        : undefined;
      this.outputBar.show();
    } else {
      this.buildBar.hide();
      this.outputBar.hide();
    }
  }

  getTreeItem(element) {
    return element;
  }

  getChildren(element) {
    if (!this.services.length) {
      return [
        new ShipEnvNode('No services detected', vscode.TreeItemCollapsibleState.None, {
          icon: 'info',
          description: 'Open a Java / Node / Python / .NET / Go / Docker repo',
        }),
        new ShipEnvNode('Rescan Workspace', vscode.TreeItemCollapsibleState.None, {
          icon: 'refresh',
          command: { command: 'shipEnv.rescan', title: 'Rescan Workspace' },
        }),
      ];
    }

    if (!element) {
      const active = this.getActiveService();
      const prof = this.getActiveProfile(active);
      const { uiMode } = this.getConfig();
      return [
        new ShipEnvNode(`Services (${this.services.length})`, vscode.TreeItemCollapsibleState.Expanded, { kind: 'group-services', icon: 'folder-library' }),
        new ShipEnvNode(`Profiles — ${active ? active.name : ''}`, vscode.TreeItemCollapsibleState.Expanded, { kind: 'group-profiles', icon: 'layers', description: prof.toUpperCase() }),
        new ShipEnvNode('Build & Guardrails', vscode.TreeItemCollapsibleState.Expanded, { kind: 'group-actions', icon: 'tools', description: `UI: ${uiMode}` }),
        new ShipEnvNode('Artifacts on Disk', vscode.TreeItemCollapsibleState.Collapsed, { kind: 'group-artifacts', icon: 'package' }),
        new ShipEnvNode(`Build History (${this.history.length})`, vscode.TreeItemCollapsibleState.Collapsed, { kind: 'group-history', icon: 'history' }),
      ];
    }

    const active = this.getActiveService();
    const activeProf = this.getActiveProfile(active);

    if (element.kind === 'group-services') {
      return this.services.map((s) => {
        const isAct = active && s.id === active.id;
        const p = this.getActiveProfile(s);
        return new ShipEnvNode(s.name, vscode.TreeItemCollapsibleState.None, {
          kind: 'service',
          contextValue: 'service',
          payload: s,
          description: `${s.framework} · .${s.packaging} · ${p}`,
          tooltip: `${s.relPath}\nProfiles: ${s.profiles.join(', ')}${s.hasDocker ? '\nDockerfile detected' : ''}`,
          icon: isAct ? 'pass-filled' : 'circle-outline',
          color: isAct ? new vscode.ThemeColor('testing.iconPassed') : undefined,
          command: { command: 'shipEnv.selectServiceById', title: 'Select', arguments: [s.id] },
        });
      });
    }

    if (element.kind === 'group-profiles' && active) {
      return active.profiles.map((p) => {
        const isAct = p === activeProf;
        const prod = isProdProfile(p);
        return new ShipEnvNode(p, vscode.TreeItemCollapsibleState.None, {
          kind: 'profile',
          contextValue: 'profile',
          payload: { service: active, profile: p },
          description: isAct ? 'active' : (prod ? 'production' : ''),
          icon: isAct ? 'check' : (prod ? 'warning' : 'circle-small'),
          color: prod ? new vscode.ThemeColor('editorWarning.foreground') : undefined,
          command: { command: 'shipEnv.treeActivateProfile', title: 'Activate Profile', arguments: [{ payload: { service: active, profile: p } }] },
        });
      });
    }

    if (element.kind === 'group-actions' && active) {
      const items = [
        new ShipEnvNode(`Build ${active.name} (.${active.packaging})`, vscode.TreeItemCollapsibleState.None, {
          icon: 'package',
          description: activeProf,
          command: { command: 'shipEnv.buildArtifact', title: 'Build Artifact' },
        }),
        new ShipEnvNode('Open Build Output Folder', vscode.TreeItemCollapsibleState.None, {
          icon: 'folder-opened',
          description: active.type === 'maven' ? 'target/' : (active.type === 'gradle' ? 'build/libs/' : 'dist/'),
          command: { command: 'shipEnv.openOutput', title: 'Open Build Folder' },
        }),
        new ShipEnvNode('Run Prod Guardrail Scan', vscode.TreeItemCollapsibleState.None, {
          icon: 'shield',
          description: activeProf,
          command: { command: 'shipEnv.scanGuardrails', title: 'Scan Guardrails' },
        }),
        new ShipEnvNode('Compare Two Profiles', vscode.TreeItemCollapsibleState.None, {
          icon: 'diff',
          command: { command: 'shipEnv.diffProfiles', title: 'Diff Profiles' },
        }),
      ];
      if (active.hasDocker) {
        items.push(new ShipEnvNode('Build Docker Image', vscode.TreeItemCollapsibleState.None, {
          icon: 'server-environment',
          description: activeProf,
          command: { command: 'shipEnv.buildDocker', title: 'Build Docker' },
        }));
      }
      if (this.services.length > 1) {
        items.push(new ShipEnvNode('Build All Services', vscode.TreeItemCollapsibleState.None, {
          icon: 'run-all',
          command: { command: 'shipEnv.buildAll', title: 'Build All' },
        }));
      }
      items.push(new ShipEnvNode('Check Required Build Tools', vscode.TreeItemCollapsibleState.None, {
        icon: 'wrench',
        command: { command: 'shipEnv.checkDependencies', title: 'Check Dependencies' },
      }));
      items.push(new ShipEnvNode('Switch UI Mode', vscode.TreeItemCollapsibleState.None, {
        icon: 'layout',
        description: this.getConfig().uiMode,
        command: { command: 'shipEnv.switchUiMode', title: 'Switch UI Mode' },
      }));
      return items;
    }

    if (element.kind === 'group-artifacts' && active) {
      const dirs = [
        path.join(active.dir, 'target'),
        path.join(active.dir, 'build', 'libs'),
        path.join(active.dir, 'dist'),
        path.join(active.dir, 'publish', activeProf),
      ];
      const outDir = this.getResolvedOutputDir();
      if (outDir) dirs.unshift(outDir);
      const seen = new Set();
      const nodes = [];
      for (const d of dirs) {
        for (const a of findLatestArtifacts(d)) {
          if (seen.has(a.path)) continue;
          seen.add(a.path);
          nodes.push(new ShipEnvNode(a.name, vscode.TreeItemCollapsibleState.None, {
            kind: 'artifact',
            contextValue: 'artifact',
            payload: a,
            description: formatBytes(a.size),
            tooltip: `${a.path}\nUpdated: ${new Date(a.mtimeMs).toLocaleString()}`,
            icon: 'file-zip',
            command: { command: 'shipEnv.treeInspectArtifact', title: 'Inspect', arguments: [{ payload: a }] },
          }));
        }
      }
      return nodes.length ? nodes.slice(0, 12) : [new ShipEnvNode('No artifacts built yet', vscode.TreeItemCollapsibleState.None, { icon: 'info' })];
    }

    if (element.kind === 'group-history') {
      if (!this.history.length) return [new ShipEnvNode('No builds recorded yet', vscode.TreeItemCollapsibleState.None, { icon: 'info' })];
      return this.history.slice(0, 10).map((h) => new ShipEnvNode(
        `${h.service} (${h.profile})`,
        vscode.TreeItemCollapsibleState.None,
        {
          icon: h.ok ? 'pass' : 'error',
          color: new vscode.ThemeColor(h.ok ? 'testing.iconPassed' : 'testing.iconFailed'),
          description: `${h.artifact || h.status} · ${h.time}`,
          tooltip: h.sha256 ? `SHA-256: ${h.sha256}\nPath: ${h.path}` : (h.detail || ''),
        },
      ));
    }
    return [];
  }

  getResolvedOutputDir() {
    const raw = this.getConfig().outputDir;
    if (!raw) return '';
    return path.isAbsolute(raw) ? raw : path.join(this.getWorkspaceRoot(), raw);
  }

  async openMarkdownReport(title, markdown) {
    const doc = await vscode.workspace.openTextDocument({ content: `# ${title}\n\n${markdown}`, language: 'markdown' });
    await vscode.window.showTextDocument(doc, { preview: false });
  }

  async promptSwitchProfile() {
    const svc = this.getActiveService();
    if (!svc) {
      vscode.window.showInformationMessage('ShipEnv: No buildable services detected in this workspace.');
      return;
    }
    const active = this.getActiveProfile(svc);
    const picked = await vscode.window.showQuickPick(
      svc.profiles.map((p) => ({
        label: p === active ? `$(check) ${p}` : p,
        description: isProdProfile(p) ? 'Production (guardrails enabled)' : '',
        profile: p,
      })),
      { placeHolder: `Active profile for ${svc.name} (${svc.framework})` },
    );
    if (!picked) return;
    await this.setActiveProfile(svc, picked.profile);
  }

  async promptSelectService() {
    if (!this.services.length) return;
    const picked = await vscode.window.showQuickPick(
      this.services.map((s) => ({
        label: s.name,
        description: `${s.framework} · .${s.packaging}`,
        detail: `${s.relPath} — profiles: ${s.profiles.join(', ')}`,
        service: s,
      })),
      { placeHolder: 'Select active service' },
    );
    if (!picked) return;
    this.activeServiceId = picked.service.id;
    await this.context.globalState.update(STATE_ACTIVE_SERVICE, this.activeServiceId);
    this.updateStatusBar();
    this.onDidChangeEmitter.fire(undefined);
  }

  async runGuardrailScan(svc = this.getActiveService()) {
    if (!svc) return;
    const prof = this.getActiveProfile(svc);
    const res = scanServiceConfigs(svc, prof);
    const lines = [
      `**Service:** ${svc.name} (\`${svc.relPath}\`)`,
      `**Profile:** \`${prof}\` · **Files scanned:** ${res.scannedFiles.join(', ') || 'None'}`,
      `**Result:** ${res.blockers} blocker(s), ${res.warnings} warning(s)`,
      '',
    ];
    if (!res.findings.length) {
      lines.push('All guardrail checks passed cleanly.');
    } else {
      lines.push('| Severity | File | Line | Rule | Finding | Snippet |', '| --- | --- | ---: | --- | --- | --- |');
      for (const f of res.findings) {
        lines.push(`| ${f.severity.toUpperCase()} | \`${f.file}\` | ${f.line} | \`${f.ruleId}\` | ${f.message} | \`${f.snippet.replace(/\|/g, '\\|')}\` |`);
      }
    }
    await this.openMarkdownReport(`ShipEnv Guardrail Scan — ${svc.name} (${prof})`, lines.join('\n'));
    return res;
  }

  async diffProfiles() {
    const svc = this.getActiveService();
    if (!svc || svc.profiles.length < 2) {
      vscode.window.showInformationMessage('ShipEnv: Need at least 2 detected profiles to compare.');
      return;
    }
    const a = await vscode.window.showQuickPick(svc.profiles, { placeHolder: 'Select first profile (e.g. dev)' });
    if (!a) return;
    const b = await vscode.window.showQuickPick(svc.profiles.filter((p) => p !== a), { placeHolder: `Compare "${a}" against...` });
    if (!b) return;
    const diff = diffProfileConfigs(svc, a, b);
    const lines = [
      `**Service:** ${svc.name} · **Comparing:** \`${a}\` vs \`${b}\` (${diff.totalKeys} keys, secrets masked)`,
      '',
      `### Missing in \`${a}\` (${diff.missingInA.length})`,
      ...(diff.missingInA.length ? diff.missingInA.map((x) => `- \`${x.key}\` = \`${x.valueB}\``) : ['- None']),
      '',
      `### Missing in \`${b}\` (${diff.missingInB.length})`,
      ...(diff.missingInB.length ? diff.missingInB.map((x) => `- \`${x.key}\` = \`${x.valueA}\``) : ['- None']),
      '',
      `### Different Values (${diff.different.length})`,
      ...(diff.different.length
        ? ['| Key | `' + a + '` | `' + b + '` |', '| --- | --- | --- |', ...diff.different.map((x) => `| \`${x.key}\` | \`${x.valueA}\` | \`${x.valueB}\` |`)]
        : ['- All shared keys match.']),
    ];
    await this.openMarkdownReport(`ShipEnv Profile Diff — ${svc.name} (${a} vs ${b})`, lines.join('\n'));
  }

  zipDirectoryToFile(srcDir, zipPath, excludeDirs = []) {
    const py = [
      'import json, os, sys, zipfile',
      'src, dst, excl = sys.argv[1], sys.argv[2], set(json.loads(sys.argv[3]))',
      'with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as z:',
      '  for root, dirs, files in os.walk(src):',
      '    dirs[:] = [d for d in dirs if d not in excl]',
      '    for f in files:',
      '      fp = os.path.join(root, f)',
      '      z.write(fp, os.path.relpath(fp, src))',
    ].join('\n');
    execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', py, srcDir, zipPath, JSON.stringify(excludeDirs)], { timeout: 60000 });
  }

  async inspectArtifactFile(filePath, profile = '') {
    if (!filePath || !fs.existsSync(filePath)) return;
    const svc = this.getActiveService();
    const prof = profile || this.getActiveProfile(svc) || 'prod';
    const digest = sha256File(filePath);
    const st = fs.statSync(filePath);
    const insp = inspectArchive(filePath, prof);
    const lines = [
      `**Artifact:** \`${path.basename(filePath)}\``,
      `**Path:** \`${filePath}\``,
      `**Size:** ${formatBytes(st.size)} · **SHA-256:** \`${digest}\``,
      '',
    ];
    if (!insp.ok) {
      lines.push(`_Inspector note: ${insp.error}_`);
    } else {
      const emb = verifyEmbeddedActiveProfile(insp.configs, prof);
      lines.push(`**Entries:** ${insp.totalEntries} · **Active profile (\`${prof}\`) file embedded:** ${insp.hasProfileConfig ? 'YES' : 'NO'}`);
      if (emb.foundProfile) {
        lines.push(`**Baked \`spring.profiles.active\` in \`${emb.file}\`:** \`${emb.foundProfile}\` ${emb.verified ? '(MATCHES)' : `(MISMATCH — expected ${prof})`}`);
      }
      lines.push('', '### Embedded Config Files', ...(insp.configFiles.length ? insp.configFiles.map((c) => `- \`${c}\``) : ['- None detected']));
      lines.push('', `### Embedded Guardrail Findings (${insp.blockers} blockers, ${insp.warnings} warnings)`);
      if (!insp.findings.length) {
        lines.push('- Clean — zero leaked dev URLs, debug flags, or weak credentials detected.');
      } else {
        for (const f of insp.findings) {
          lines.push(`- **${f.severity.toUpperCase()}** \`${f.file}:${f.line}\` — ${f.message} (\`${f.snippet}\`)`);
        }
      }
    }
    await this.openMarkdownReport(`ShipEnv Artifact Inspection — ${path.basename(filePath)}`, lines.join('\n'));
  }

  async promptInspectArtifact() {
    const uris = await vscode.window.showOpenDialog({
      canSelectMany: false,
      filters: { Artifacts: ['war', 'jar', 'zip', 'whl'] },
      title: 'Select artifact to inspect',
    });
    if (!uris || !uris[0]) return;
    await this.inspectArtifactFile(uris[0].fsPath);
  }

  async buildService(svc = this.getActiveService(), mode = 'artifact') {
    if (!svc) {
      vscode.window.showInformationMessage('ShipEnv: No service selected.');
      return;
    }
    const prof = this.getActiveProfile(svc);
    const cfg = this.getConfig();

    // Preflight required OS tool check (prompts user cleanly instead of crashing with ENOENT)
    const depCheck = await this.checkDependencies([svc], { mode, prompt: true, modal: true, onLoad: false });
    if (!depCheck.ok) {
      this.output.appendLine(`Build paused — missing required tool(s): ${depCheck.missing.map((m) => m.toolId).join(', ')}`);
      return false;
    }

    // Pre-build prod guardrail check
    if (cfg.guardrailBeforeProd && isProdProfile(prof)) {
      const scan = scanServiceConfigs(svc, prof);
      if (scan.blockers > 0) {
        const pick = await vscode.window.showWarningMessage(
          `ShipEnv blocked ${scan.blockers} prod guardrail issue(s) in ${svc.name} (${prof}).`,
          { modal: true },
          'View Report',
          'Build Anyway',
        );
        if (pick === 'View Report') {
          await this.runGuardrailScan(svc);
          return;
        }
        if (pick !== 'Build Anyway') return;
      }
    }

    const plan = mode === 'docker'
      ? planDockerCommand(svc, prof)
      : planBuildCommand(svc, prof, { skipTests: cfg.skipTestsOnBuild, zipFrontend: cfg.zipFrontend });

    // Temporarily bake spring.profiles.active=<prof> into base application.{properties,yml}
    // during Maven/Gradle builds so the packaged .war/.jar boots with the chosen profile on Tomcat.
    let baked = null;
    if (mode !== 'docker' && cfg.bakeSpringProfile && (svc.type === 'maven' || svc.type === 'gradle')) {
      try {
        baked = prepareBakedProfile(svc, prof);
        if (baked && baked.changed) {
          await this.context.globalState.update(STATE_PENDING_RESTORE, baked);
          this.output.appendLine(`Baked spring.profiles.active=${prof} into ${baked.filePath} (will restore after build)`);
        }
      } catch (e) {
        this.output.appendLine(`Bake skipped: ${e.message || e}`);
        baked = null;
      }
    }

    const procExec = new vscode.ProcessExecution(plan.cmd, plan.args, { cwd: plan.cwd, env: plan.env });
    const task = new vscode.Task(
      { type: 'shipenv', service: svc.id, profile: prof },
      vscode.TaskScope.Workspace,
      plan.label,
      'ShipEnv',
      procExec,
    );
    task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Shared };

    let execution;
    try {
      execution = await vscode.tasks.executeTask(task);
    } catch (err) {
      if (baked && baked.changed) {
        restoreBakedProfile(baked);
        await this.context.globalState.update(STATE_PENDING_RESTORE, null);
      }
      throw err;
    }

    return new Promise((resolve) => {
      const sub = vscode.tasks.onDidEndTaskProcess(async (ev) => {
        if (ev.execution !== execution) return;
        sub.dispose();

        // Always restore original source config immediately after build ends (pass or fail)
        if (baked && baked.changed) {
          const restored = restoreBakedProfile(baked);
          await this.context.globalState.update(STATE_PENDING_RESTORE, null);
          this.output.appendLine(restored
            ? `Restored original ${baked.filePath}`
            : `Warning: could not restore ${baked.filePath}`);
        }

        const ok = ev.exitCode === 0;
        const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        if (!ok) {
          this.history.unshift({ service: svc.name, profile: prof, ok: false, status: `exit ${ev.exitCode}`, time: timeStr });
          this.history = this.history.slice(0, 30);
          await this.context.globalState.update(STATE_HISTORY, this.history);
          this.onDidChangeEmitter.fire(undefined);
          vscode.window.showErrorMessage(
            svc.type === 'python'
              ? `ShipEnv: Python build failed (exit ${ev.exitCode}). If 'build' is missing, run: python3 -m pip install build`
              : `ShipEnv: Build failed for ${svc.name} (${prof}) — exit ${ev.exitCode}.`,
          );
          resolve(false);
          return;
        }

        let finalArtifact = null;
        let digest = '';
        if (mode === 'docker') {
          finalArtifact = { name: plan.imageTag, path: svc.dir };
        } else {
          if (plan.zipAfter && fs.existsSync(plan.outputDir)) {
            const zipDir = this.getResolvedOutputDir() || path.join(svc.dir, 'shipenv-artifacts');
            fs.mkdirSync(zipDir, { recursive: true });
            const zipName = `${svc.name}-${prof}-${svc.version}-${formatTimestamp()}.zip`.replace(/[^A-Za-z0-9._-]/g, '-');
            const zipPath = path.join(zipDir, zipName);
            try {
              this.zipDirectoryToFile(plan.outputDir, zipPath, plan.zipExclude || []);
              finalArtifact = { name: zipName, path: zipPath };
            } catch (e) {
              this.output.appendLine(`Zip skipped: ${e.message || e}`);
            }
          }
          if (!finalArtifact) {
            const found = plan.expectedFile && fs.existsSync(plan.expectedFile)
              ? [{ name: path.basename(plan.expectedFile), path: plan.expectedFile }]
              : findLatestArtifacts(plan.outputDir, plan.artifactExt);
            finalArtifact = found[0] || null;
          }
          if (finalArtifact && fs.existsSync(finalArtifact.path)) {
            const destDir = this.getResolvedOutputDir();
            if (destDir) {
              const staged = stageArtifact(finalArtifact.path, destDir, svc.name, prof, svc.version);
              if (staged) finalArtifact = staged;
            }
            digest = finalArtifact.sha256 || sha256File(finalArtifact.path);
          }
        }

        this.history.unshift({
          service: svc.name,
          profile: prof,
          ok: true,
          status: 'ok',
          artifact: finalArtifact ? finalArtifact.name : 'done',
          path: finalArtifact ? finalArtifact.path : '',
          sha256: digest,
          time: timeStr,
        });
        this.history = this.history.slice(0, 30);
        await this.context.globalState.update(STATE_HISTORY, this.history);
        this.onDidChangeEmitter.fire(undefined);

        let verifiedNote = '';
        if (finalArtifact && mode !== 'docker' && /\.(war|jar)$/i.test(finalArtifact.path)) {
          const check = inspectArchive(finalArtifact.path, prof);
          if (check.ok) {
            const emb = verifyEmbeddedActiveProfile(check.configs, prof);
            if (emb.foundProfile) {
              verifiedNote = emb.verified
                ? ` · active=${emb.foundProfile} ✓`
                : ` · WARNING active=${emb.foundProfile} ≠ ${prof}`;
            }
          }
        }

        const actions = finalArtifact && mode !== 'docker' ? ['Show in Folder', 'Open File', 'Inspect Artifact'] : [];
        const pick = await vscode.window.showInformationMessage(
          `ShipEnv: Built ${svc.name} (${prof})${finalArtifact ? ` → ${finalArtifact.name}` : ''}${verifiedNote}`,
          ...actions,
        );
        if (pick === 'Show in Folder' && finalArtifact) {
          vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(finalArtifact.path));
        } else if (pick === 'Open File' && finalArtifact) {
          this.openArtifactFile(finalArtifact.path);
        } else if (pick === 'Inspect Artifact' && finalArtifact) {
          await this.inspectArtifactFile(finalArtifact.path, prof);
        }
        resolve(true);
      });
    });
  }

  async buildAll() {
    for (const svc of this.services) {
      await this.buildService(svc, 'artifact');
    }
  }

  async switchUiMode() {
    const current = this.getConfig().uiMode;
    const picked = await vscode.window.showQuickPick([
      { label: 'Full Mode (default)', description: 'Status Bar profile + Build buttons + Sidebar Tree View', id: 'full' },
      { label: 'Sidebar Mode', description: 'Compact Status Bar profile + Sidebar Tree View', id: 'sidebar' },
      { label: 'Minimal Mode', description: 'Status Bar + Command Palette only (hides Activity Bar icon)', id: 'minimal' },
    ], { placeHolder: `Switch ShipEnv UI Mode (currently: ${current})` });
    if (!picked) return;
    await vscode.workspace.getConfiguration('shipEnv').update('uiMode', picked.id, vscode.ConfigurationTarget.Global);
    this.updateStatusBar();
    this.onDidChangeEmitter.fire(undefined);
    vscode.window.setStatusBarMessage(`ShipEnv UI Mode: ${picked.id}`, 3000);
  }

  async initConfig() {
    const root = this.getWorkspaceRoot();
    if (!root) {
      vscode.window.showWarningMessage('ShipEnv: Open a workspace folder first.');
      return;
    }
    const target = path.join(root, 'shipenv.config.json');
    if (!fs.existsSync(target)) {
      const sample = {
        profiles: ['dev', 'qa', 'staging', 'prod'],
        outputDir: 'releases',
      };
      fs.writeFileSync(target, JSON.stringify(sample, null, 2) + '\n', 'utf8');
    }
    const doc = await vscode.workspace.openTextDocument(target);
    await vscode.window.showTextDocument(doc);
  }

  openArtifactFile(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return;
    if (process.platform === 'linux') {
      const p = spawn('xdg-open', [filePath], { detached: true, stdio: 'ignore' });
      p.on('error', () => vscode.env.openExternal(vscode.Uri.file(filePath)));
      p.unref();
    } else if (process.platform === 'darwin') {
      const p = spawn('open', [filePath], { detached: true, stdio: 'ignore' });
      p.on('error', () => vscode.env.openExternal(vscode.Uri.file(filePath)));
      p.unref();
    } else {
      vscode.env.openExternal(vscode.Uri.file(filePath));
    }
  }

  async openLastArtifact() {
    const svc = this.getActiveService();
    const last = this.history.find((h) => h.ok && h.path && fs.existsSync(h.path) && (!svc || h.service === svc.name));
    if (last) {
      this.openArtifactFile(last.path);
    } else {
      vscode.window.showInformationMessage('ShipEnv: No built artifact recorded yet — run a build first.');
    }
  }

  async openOutputFolder() {
    const svc = this.getActiveService();
    const last = this.history.find((h) => h.ok && h.path && fs.existsSync(h.path) && (!svc || h.service === svc.name));
    if (last) {
      vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(last.path));
      return;
    }
    let fallbackDir = this.getResolvedOutputDir();
    if (!fallbackDir && svc) {
      try {
        fallbackDir = planBuildCommand(svc, this.getActiveProfile(svc)).outputDir;
      } catch {}
    }
    if (fallbackDir && fs.existsSync(fallbackDir)) {
      vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(fallbackDir));
    } else {
      vscode.window.showInformationMessage('ShipEnv: No output folder exists yet — run a build first.');
    }
  }
}

function activate(context) {
  const ctrl = new ShipEnvController(context);
  const tree = vscode.window.createTreeView('shipEnv.treeView', { treeDataProvider: ctrl, showCollapseAll: true });

  context.subscriptions.push(
    tree,
    vscode.commands.registerCommand('shipEnv.switchProfile', () => ctrl.promptSwitchProfile()),
    vscode.commands.registerCommand('shipEnv.buildArtifact', () => ctrl.buildService(ctrl.getActiveService(), 'artifact')),
    vscode.commands.registerCommand('shipEnv.buildAll', () => ctrl.buildAll()),
    vscode.commands.registerCommand('shipEnv.buildDocker', () => ctrl.buildService(ctrl.getActiveService(), 'docker')),
    vscode.commands.registerCommand('shipEnv.scanGuardrails', () => ctrl.runGuardrailScan()),
    vscode.commands.registerCommand('shipEnv.inspectArtifact', () => ctrl.promptInspectArtifact()),
    vscode.commands.registerCommand('shipEnv.diffProfiles', () => ctrl.diffProfiles()),
    vscode.commands.registerCommand('shipEnv.selectService', () => ctrl.promptSelectService()),
    vscode.commands.registerCommand('shipEnv.selectServiceById', async (id) => {
      ctrl.activeServiceId = id;
      await context.globalState.update(STATE_ACTIVE_SERVICE, id);
      ctrl.updateStatusBar();
      ctrl.onDidChangeEmitter.fire(undefined);
    }),
    vscode.commands.registerCommand('shipEnv.openOutput', () => ctrl.openOutputFolder()),
    vscode.commands.registerCommand('shipEnv.openLastArtifact', () => ctrl.openLastArtifact()),
    vscode.commands.registerCommand('shipEnv.rescan', () => ctrl.scanWorkspace()),
    vscode.commands.registerCommand('shipEnv.initConfig', () => ctrl.initConfig()),
    vscode.commands.registerCommand('shipEnv.switchUiMode', () => ctrl.switchUiMode()),
    vscode.commands.registerCommand('shipEnv.checkDependencies', () => ctrl.checkDependencies(ctrl.services, { prompt: true, onLoad: false })),
    vscode.commands.registerCommand('shipEnv.sponsor', () => vscode.env.openExternal(vscode.Uri.parse(SPONSOR_URL))),
    vscode.commands.registerCommand('shipEnv.treeActivateProfile', (node) => node && node.payload && ctrl.setActiveProfile(node.payload.service, node.payload.profile)),
    vscode.commands.registerCommand('shipEnv.treeBuildService', (node) => node && node.payload && ctrl.buildService(node.payload, 'artifact')),
    vscode.commands.registerCommand('shipEnv.treeInspectArtifact', (node) => node && node.payload && ctrl.inspectArtifactFile(node.payload.path)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('shipEnv')) {
        ctrl.updateStatusBar();
        ctrl.onDidChangeEmitter.fire(undefined);
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => ctrl.scanWorkspace()),
  );
}

module.exports = { activate, deactivate: () => {} };
