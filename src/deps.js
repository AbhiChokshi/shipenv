'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function defaultCommandExists(cmd, opts = {}) {
  const platform = opts.platform || process.platform;
  const bin = platform === 'win32' ? 'where' : 'which';
  try {
    execFileSync(bin, [cmd], { stdio: 'ignore', timeout: 3000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function defaultPythonHasBuild(pyCmd) {
  try {
    execFileSync(pyCmd, ['-m', 'build', '--version'], { stdio: 'ignore', timeout: 4000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function detectPackageManager(opts = {}) {
  const platform = opts.platform || process.platform;
  const exists = opts.commandExists || ((c) => defaultCommandExists(c, { platform }));
  const isRoot = typeof process.getuid === 'function' ? process.getuid() === 0 : false;

  if (platform === 'win32') {
    if (exists('winget')) return { id: 'winget', label: 'winget', requiresSudo: false };
    if (exists('choco')) return { id: 'choco', label: 'Chocolatey', requiresSudo: true };
    if (exists('scoop')) return { id: 'scoop', label: 'Scoop', requiresSudo: false };
    return { id: 'manual', label: 'manual download', requiresSudo: false };
  }
  if (platform === 'darwin') {
    if (exists('brew')) return { id: 'brew', label: 'Homebrew', requiresSudo: false };
    return { id: 'manual', label: 'Homebrew / manual download', requiresSudo: false };
  }
  // Linux / Unix
  if (exists('apt-get')) return { id: 'apt', label: 'apt-get', requiresSudo: !isRoot };
  if (exists('dnf')) return { id: 'dnf', label: 'dnf', requiresSudo: !isRoot };
  if (exists('pacman')) return { id: 'pacman', label: 'pacman', requiresSudo: !isRoot };
  if (exists('zypper')) return { id: 'zypper', label: 'zypper', requiresSudo: !isRoot };
  if (exists('apk')) return { id: 'apk', label: 'apk', requiresSudo: !isRoot };
  return { id: 'manual', label: 'package manager / manual download', requiresSudo: false };
}

const INSTALL_SPECS = {
  mvn: {
    displayName: 'Apache Maven (mvn)',
    url: 'https://maven.apache.org/download.cgi',
    apt: 'sudo apt-get update && sudo apt-get install -y maven',
    dnf: 'sudo dnf install -y maven',
    pacman: 'sudo pacman -S --needed maven',
    zypper: 'sudo zypper install -y maven',
    apk: 'apk add maven',
    brew: 'brew install maven',
    winget: 'winget install --id Apache.Maven -e',
    choco: 'choco install maven -y',
    scoop: 'scoop install maven',
  },
  gradle: {
    displayName: 'Gradle',
    url: 'https://gradle.org/install/',
    apt: 'sudo apt-get update && sudo apt-get install -y gradle',
    dnf: 'sudo dnf install -y gradle',
    pacman: 'sudo pacman -S --needed gradle',
    zypper: 'sudo zypper install -y gradle',
    apk: 'apk add gradle',
    brew: 'brew install gradle',
    winget: 'winget install --id Gradle.Gradle -e',
    choco: 'choco install gradle -y',
    scoop: 'scoop install gradle',
  },
  java: {
    displayName: 'Java JDK (java)',
    url: 'https://adoptium.net/',
    apt: 'sudo apt-get update && sudo apt-get install -y default-jdk',
    dnf: 'sudo dnf install -y java-21-openjdk-devel',
    pacman: 'sudo pacman -S --needed jdk-openjdk',
    zypper: 'sudo zypper install -y java-21-openjdk-devel',
    apk: 'apk add openjdk21',
    brew: 'brew install openjdk',
    winget: 'winget install --id EclipseAdoptium.Temurin.21.JDK -e',
    choco: 'choco install temurin21 -y',
    scoop: 'scoop install temurin21-jdk',
  },
  node: {
    displayName: 'Node.js & npm',
    url: 'https://nodejs.org/',
    apt: 'sudo apt-get update && sudo apt-get install -y nodejs npm',
    dnf: 'sudo dnf install -y nodejs npm',
    pacman: 'sudo pacman -S --needed nodejs npm',
    zypper: 'sudo zypper install -y nodejs npm',
    apk: 'apk add nodejs npm',
    brew: 'brew install node',
    winget: 'winget install --id OpenJS.NodeJS.LTS -e',
    choco: 'choco install nodejs-lts -y',
    scoop: 'scoop install nodejs-lts',
  },
  python: {
    displayName: 'Python 3',
    url: 'https://www.python.org/downloads/',
    apt: 'sudo apt-get update && sudo apt-get install -y python3 python3-pip python3-venv',
    dnf: 'sudo dnf install -y python3 python3-pip',
    pacman: 'sudo pacman -S --needed python python-pip',
    zypper: 'sudo zypper install -y python3 python3-pip',
    apk: 'apk add python3 py3-pip',
    brew: 'brew install python',
    winget: 'winget install --id Python.Python.3.12 -e',
    choco: 'choco install python -y',
    scoop: 'scoop install python',
  },
  'py-build': {
    displayName: 'Python build module (python -m build)',
    url: 'https://pypi.org/project/build/',
    any: (opts) => `${opts.pyCmd || 'python3'} -m pip install --user build`,
    noSudo: true,
  },
  dotnet: {
    displayName: '.NET SDK (dotnet)',
    url: 'https://dotnet.microsoft.com/download',
    apt: 'sudo apt-get update && sudo apt-get install -y dotnet-sdk-8.0',
    dnf: 'sudo dnf install -y dotnet-sdk-8.0',
    pacman: 'sudo pacman -S --needed dotnet-sdk',
    zypper: 'sudo zypper install -y dotnet-sdk-8.0',
    apk: 'apk add dotnet8-sdk',
    brew: 'brew install --cask dotnet-sdk',
    winget: 'winget install --id Microsoft.DotNet.SDK.8 -e',
    choco: 'choco install dotnet-8.0-sdk -y',
    scoop: 'scoop install dotnet-sdk',
  },
  go: {
    displayName: 'Go (go)',
    url: 'https://go.dev/dl/',
    apt: 'sudo apt-get update && sudo apt-get install -y golang-go',
    dnf: 'sudo dnf install -y golang',
    pacman: 'sudo pacman -S --needed go',
    zypper: 'sudo zypper install -y go',
    apk: 'apk add go',
    brew: 'brew install go',
    winget: 'winget install --id GoLang.Go -e',
    choco: 'choco install golang -y',
    scoop: 'scoop install go',
  },
  docker: {
    displayName: 'Docker',
    url: 'https://docs.docker.com/get-docker/',
    apt: 'sudo apt-get update && sudo apt-get install -y docker.io',
    dnf: 'sudo dnf install -y docker',
    pacman: 'sudo pacman -S --needed docker',
    zypper: 'sudo zypper install -y docker',
    apk: 'apk add docker',
    brew: 'brew install --cask docker',
    winget: 'winget install --id Docker.DockerDesktop -e',
    choco: 'choco install docker-desktop -y',
    scoop: 'scoop install docker',
  },
};

function getInstallSuggestion(toolId, pkgMgr, extra = {}) {
  const spec = INSTALL_SPECS[toolId];
  if (!spec) {
    return { toolId, displayName: toolId, command: '', url: '', requiresSudo: false, pkgMgr: pkgMgr.label };
  }
  if (typeof spec.any === 'function') {
    return {
      toolId,
      displayName: spec.displayName,
      command: spec.any(extra),
      url: spec.url,
      requiresSudo: false,
      pkgMgr: 'pip',
    };
  }
  let command = spec[pkgMgr.id] || '';
  if (command && !pkgMgr.requiresSudo && command.startsWith('sudo ')) {
    command = command.replace(/^sudo\s+/, '');
  }
  return {
    toolId,
    displayName: spec.displayName,
    command,
    url: spec.url,
    requiresSudo: Boolean(command && /\bsudo\b/.test(command)),
    pkgMgr: pkgMgr.label,
  };
}

function getRequiredToolsForService(service, opts = {}) {
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const mode = opts.mode || 'artifact';
  const needed = [];

  if (mode === 'docker') {
    needed.push({ toolId: 'docker', cmd: 'docker', service: service.name });
    return needed;
  }

  switch (service.type) {
    case 'maven': {
      needed.push({ toolId: 'java', cmd: 'java', service: service.name });
      if (service.hasWrapper) {
        const wrapper = path.join(service.dir, isWin ? 'mvnw.cmd' : 'mvnw');
        needed.push({ toolId: 'mvnw-exec', wrapperPath: wrapper, isWrapper: true, service: service.name });
      } else {
        needed.push({ toolId: 'mvn', cmd: 'mvn', service: service.name });
      }
      break;
    }
    case 'gradle': {
      needed.push({ toolId: 'java', cmd: 'java', service: service.name });
      if (service.hasWrapper) {
        const wrapper = path.join(service.dir, isWin ? 'gradlew.bat' : 'gradlew');
        needed.push({ toolId: 'gradlew-exec', wrapperPath: wrapper, isWrapper: true, service: service.name });
      } else {
        needed.push({ toolId: 'gradle', cmd: 'gradle', service: service.name });
      }
      break;
    }
    case 'vite':
    case 'angular':
    case 'nextjs':
    case 'react':
    case 'node':
      needed.push({ toolId: 'node', cmd: isWin ? 'npm.cmd' : 'npm', service: service.name });
      break;
    case 'python':
      needed.push({ toolId: 'python', cmd: isWin ? 'python' : 'python3', service: service.name });
      break;
    case 'dotnet':
      needed.push({ toolId: 'dotnet', cmd: 'dotnet', service: service.name });
      break;
    case 'go':
      needed.push({ toolId: 'go', cmd: 'go', service: service.name });
      break;
    default:
      break;
  }
  return needed;
}

function checkServiceDependencies(services, opts = {}) {
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const exists = opts.commandExists || ((c) => defaultCommandExists(c, { platform }));
  const pyHasBuild = opts.pythonHasBuild || defaultPythonHasBuild;
  const pkgMgr = opts.pkgMgr || detectPackageManager({ platform, commandExists: exists });

  const missingMap = new Map();
  const checked = new Set();

  for (const svc of services || []) {
    const reqs = getRequiredToolsForService(svc, { platform, mode: opts.mode });
    for (const req of reqs) {
      if (req.isWrapper) {
        if (!isWin && fs.existsSync(req.wrapperPath)) {
          try {
            fs.accessSync(req.wrapperPath, fs.constants.X_OK);
          } catch {
            if (!missingMap.has(req.wrapperPath)) {
              missingMap.set(req.wrapperPath, {
                toolId: req.toolId,
                displayName: `Executable permission on ${path.basename(req.wrapperPath)}`,
                command: `chmod +x "${req.wrapperPath}"`,
                url: '',
                requiresSudo: false,
                pkgMgr: 'chmod',
                services: [svc.name],
                wrapperPath: req.wrapperPath,
              });
            }
          }
        }
        continue;
      }

      if (missingMap.has(req.toolId)) {
        if (!missingMap.get(req.toolId).services.includes(svc.name)) {
          missingMap.get(req.toolId).services.push(svc.name);
        }
        continue;
      }
      if (checked.has(req.toolId)) continue;
      checked.add(req.toolId);

      if (req.toolId === 'python') {
        const pyCmd = exists(isWin ? 'python' : 'python3') ? (isWin ? 'python' : 'python3') : (exists('python') ? 'python' : '');
        if (!pyCmd) {
          missingMap.set('python', { ...getInstallSuggestion('python', pkgMgr), services: [svc.name] });
        } else if (!pyHasBuild(pyCmd)) {
          missingMap.set('py-build', { ...getInstallSuggestion('py-build', pkgMgr, { pyCmd }), services: [svc.name] });
        }
        continue;
      }

      if (!exists(req.cmd)) {
        missingMap.set(req.toolId, { ...getInstallSuggestion(req.toolId, pkgMgr), services: [svc.name] });
      }
    }
  }

  return {
    pkgMgr,
    missing: [...missingMap.values()],
  };
}

function combineInstallCommands(missing, pkgMgr) {
  const cmds = missing.map((m) => m.command).filter(Boolean);
  if (!cmds.length) return '';
  if (pkgMgr.id === 'apt' && cmds.length > 1) {
    // Deduplicate repeated "sudo apt-get update && " prefixes so Ubuntu only updates once
    const prefix = pkgMgr.requiresSudo ? 'sudo apt-get update && ' : 'apt-get update && ';
    const stripped = cmds.map((c) => c.replace(/^(?:sudo\s+)?apt-get update\s*&&\s*/, ''));
    const allApt = stripped.every((c) => /^(?:sudo\s+)?apt-get install\b/.test(c));
    if (allApt) {
      const pkgs = stripped.flatMap((c) => c.replace(/^(?:sudo\s+)?apt-get install\s+-y\s+/, '').trim().split(/\s+/));
      const uniquePkgs = [...new Set(pkgs)].join(' ');
      return `${prefix}${pkgMgr.requiresSudo ? 'sudo ' : ''}apt-get install -y ${uniquePkgs}`;
    }
  }
  return cmds.join(' && ');
}

module.exports = {
  INSTALL_SPECS,
  detectPackageManager,
  getInstallSuggestion,
  getRequiredToolsForService,
  checkServiceDependencies,
  combineInstallCommands,
};
