'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { isProdProfile } = require('./detector');

const SECRET_KEY_RE = /(password|passwd|secret|token|api[-_]?key|private[-_]?key|client[-_]?secret|credential)/i;

const RULES = [
  {
    id: 'prod-localhost',
    severity: 'blocker',
    prodOnly: true,
    regex: /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?\b/i,
    message: 'Localhost/loopback address found in production config',
  },
  {
    id: 'prod-h2-console',
    severity: 'blocker',
    prodOnly: true,
    regex: /spring\.h2\.console\.enabled\s*[:=]\s*true/i,
    message: 'H2 database console is enabled in production config',
  },
  {
    id: 'prod-show-sql',
    severity: 'warn',
    prodOnly: true,
    regex: /spring\.jpa\.show-sql\s*[:=]\s*true/i,
    message: 'SQL query logging (show-sql=true) enabled in production',
  },
  {
    id: 'prod-debug-flag',
    severity: 'warn',
    prodOnly: true,
    regex: /(?:^\s*debug\s*[:=]\s*true\b|NODE_ENV\s*[:=]\s*['"]?development['"]?|logging\.level\.root\s*[:=]\s*DEBUG)/i,
    message: 'Debug mode or development flag detected in production config',
  },
  {
    id: 'weak-password',
    severity: 'blocker',
    prodOnly: false,
    regex: /(?:password|passwd|secret)\s*[:=]\s*['"]?(?:admin|root|1234\d*|password|changeme|test|secret)['"]?\s*$/i,
    message: 'Weak or default hardcoded credential detected',
    redact: true,
  },
  {
    id: 'raw-token',
    severity: 'blocker',
    prodOnly: false,
    regex: /(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/,
    message: 'Hardcoded secret token or private key detected',
    redact: true,
  },
];

function redactLine(line) {
  return String(line || '').replace(/([:=]\s*)(.+)$/, '$1***REDACTED***').slice(0, 120);
}

function scanConfigText(fileLabel, text, profile) {
  const prod = isProdProfile(profile);
  const findings = [];
  const lines = String(text || '').split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;

    // Flag active profile mismatch in base application.*
    if (prod && /^application\.(properties|ya?ml)$/i.test(path.basename(fileLabel))) {
      const m = trimmed.match(/(?:spring\.profiles\.active|active)\s*[:=]\s*['"]?([A-Za-z0-9._-]+)['"]?/i);
      if (m && !isProdProfile(m[1]) && !m[1].startsWith('$') && !m[1].startsWith('@')) {
        findings.push({
          ruleId: 'profile-mismatch',
          severity: 'warn',
          file: fileLabel,
          line: i + 1,
          message: `Base config hardcodes active profile "${m[1]}" while building "${profile}"`,
          snippet: trimmed.slice(0, 100),
        });
      }
    }

    for (const rule of RULES) {
      if (rule.prodOnly && !prod) continue;
      if (rule.regex.test(raw)) {
        findings.push({
          ruleId: rule.id,
          severity: rule.severity,
          file: fileLabel,
          line: i + 1,
          message: rule.message,
          snippet: rule.redact ? redactLine(trimmed) : trimmed.slice(0, 100),
        });
      }
    }
  }
  return findings;
}

function scanServiceConfigs(service, profile) {
  const files = [
    ...((service.configFiles && service.configFiles.__base__) || []),
    ...((service.configFiles && service.configFiles[profile]) || []),
  ];
  const findings = [];
  for (const fp of files) {
    try {
      const text = fs.readFileSync(fp, 'utf8');
      findings.push(...scanConfigText(path.basename(fp), text, profile));
    } catch {}
  }
  return {
    scannedFiles: files.map((f) => path.basename(f)),
    findings,
    blockers: findings.filter((f) => f.severity === 'blocker').length,
    warnings: findings.filter((f) => f.severity === 'warn').length,
  };
}

function parseKeyValues(text) {
  const map = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith('//')) continue;
    const eq = t.match(/^([A-Za-z0-9._-]+)\s*[:=]\s*(.*)$/);
    if (eq) {
      const key = eq[1];
      const val = eq[2].trim();
      map[key] = SECRET_KEY_RE.test(key) && val ? '***MASKED***' : val;
    }
  }
  return map;
}

function diffProfileConfigs(service, profileA, profileB) {
  const readAll = (prof) => {
    const fps = (service.configFiles && service.configFiles[prof]) || [];
    const merged = {};
    for (const fp of fps) {
      try {
        const text = fs.readFileSync(fp, 'utf8');
        if (fp.endsWith('.json')) {
          const obj = JSON.parse(text);
          const flat = (o, prefix = '') => {
            for (const [k, v] of Object.entries(o || {})) {
              const nk = prefix ? `${prefix}.${k}` : k;
              if (v && typeof v === 'object' && !Array.isArray(v)) flat(v, nk);
              else merged[nk] = SECRET_KEY_RE.test(nk) && v ? '***MASKED***' : String(v);
            }
          };
          flat(obj);
        } else {
          Object.assign(merged, parseKeyValues(text));
        }
      } catch {}
    }
    return merged;
  };
  const a = readAll(profileA);
  const b = readAll(profileB);
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const missingInA = [];
  const missingInB = [];
  const different = [];
  for (const k of keys) {
    if (!(k in a)) missingInA.push({ key: k, valueB: b[k] });
    else if (!(k in b)) missingInB.push({ key: k, valueA: a[k] });
    else if (a[k] !== b[k]) different.push({ key: k, valueA: a[k], valueB: b[k] });
  }
  return { profileA, profileB, missingInA, missingInB, different, totalKeys: keys.length };
}

function inspectArchive(archivePath, activeProfile) {
  if (!archivePath || !fs.existsSync(archivePath) || !/\.(war|jar|zip|whl)$/i.test(archivePath)) {
    return { ok: false, error: 'Unsupported archive format (expected .war, .jar, .zip, or .whl)', configs: [], findings: [] };
  }
  try {
    const py = [
      'import json, re, sys, zipfile',
      'p = sys.argv[1]',
      'pat = re.compile(r"(?:application[^/]*\\.(?:properties|ya?ml)|\\.env[^/]*|appsettings[^/]*\\.json)$", re.I)',
      'out = []',
      'with zipfile.ZipFile(p, "r") as z:',
      '  for name in z.namelist():',
      '    if pat.search(name):',
      '      try:',
      '        data = z.read(name).decode("utf-8", errors="replace")[:32768]',
      '        out.append({"name": name, "content": data})',
      '      except Exception:',
      '        pass',
      '  total = len(z.namelist())',
      'print(json.dumps({"totalEntries": total, "configs": out}))',
    ].join('\n');
    const stdout = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', py, archivePath], {
      timeout: 15000,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
    });
    const parsed = JSON.parse(stdout);
    const configs = parsed.configs || [];
    const findings = [];
    for (const c of configs) {
      findings.push(...scanConfigText(c.name, c.content, activeProfile));
    }
    const hasProfileConfig = configs.some((c) => new RegExp(`[-.]${activeProfile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.`, 'i').test(c.name));
    return {
      ok: true,
      totalEntries: parsed.totalEntries || 0,
      configFiles: configs.map((c) => c.name),
      configs,
      hasProfileConfig,
      findings,
      blockers: findings.filter((f) => f.severity === 'blocker').length,
      warnings: findings.filter((f) => f.severity === 'warn').length,
    };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err), configs: [], findings: [] };
  }
}

module.exports = {
  scanConfigText,
  scanServiceConfigs,
  diffProfileConfigs,
  inspectArchive,
  parseKeyValues,
  redactLine,
};
