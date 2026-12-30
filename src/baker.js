'use strict';

const fs = require('fs');
const path = require('path');
const { sanitizeProfile } = require('./detector');

function applyProfileToProperties(text, rawProfile) {
  const profile = sanitizeProfile(rawProfile);
  if (!profile) throw new Error(`Invalid profile name: "${rawProfile}"`);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  let replaced = false;
  const out = lines.map((line) => {
    if (!replaced && /^\s*spring\.profiles\.active\s*[:=]/.test(line)) {
      replaced = true;
      const m = line.match(/^(\s*spring\.profiles\.active\s*[:=]\s*)/);
      return `${m ? m[1] : 'spring.profiles.active='}${profile}`;
    }
    return line;
  });
  if (!replaced) {
    out.unshift(`spring.profiles.active=${profile}`);
  }
  return out.join(eol);
}

function applyProfileToYaml(text, rawProfile) {
  const profile = sanitizeProfile(rawProfile);
  if (!profile) throw new Error(`Invalid profile name: "${rawProfile}"`);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  let inSpring = false;
  let springIndent = -1;
  let inProfiles = false;
  let profilesIndent = -1;
  let replaced = false;
  const out = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;

    if (trimmed && !trimmed.startsWith('#')) {
      if (indent === 0) {
        inSpring = /^spring\s*:/.test(trimmed);
        springIndent = inSpring ? 0 : -1;
        inProfiles = false;
        profilesIndent = -1;
      } else if (inSpring && indent > springIndent && /^profiles\s*:/.test(trimmed)) {
        inProfiles = true;
        profilesIndent = indent;
      } else if (inProfiles && indent <= profilesIndent) {
        inProfiles = false;
      } else if (inProfiles && indent > profilesIndent && /^active\s*:/.test(trimmed) && !replaced) {
        out.push(`${' '.repeat(indent)}active: ${profile}`);
        replaced = true;
        continue;
      }
    }
    out.push(line);
  }

  if (replaced) return out.join(eol);
  // Prepend a clean YAML block without disturbing existing documents
  if (/^\s*---/m.test(text)) {
    return `spring:${eol}  profiles:${eol}    active: ${profile}${eol}---${eol}${text.replace(/^\s*---\r?\n/, '')}`;
  }
  return `spring:${eol}  profiles:${eol}    active: ${profile}${eol}${text}`;
}

function findBaseSpringConfig(service) {
  const baseList = (service && service.configFiles && service.configFiles.__base__) || [];
  // Prefer application.properties over application.yml if both exist
  const props = baseList.find((p) => /application\.properties$/i.test(p));
  if (props && fs.existsSync(props)) return { filePath: props, format: 'properties' };
  const yml = baseList.find((p) => /application\.ya?ml$/i.test(p));
  if (yml && fs.existsSync(yml)) return { filePath: yml, format: 'yaml' };
  // Fallback if base file is missing in src/main/resources
  const resDir = path.join(service.dir, 'src', 'main', 'resources');
  if (fs.existsSync(resDir)) {
    return { filePath: path.join(resDir, 'application.properties'), format: 'properties', createNew: true };
  }
  return null;
}

function prepareBakedProfile(service, rawProfile) {
  if (!service || (service.type !== 'maven' && service.type !== 'gradle')) return null;
  const target = findBaseSpringConfig(service);
  if (!target) return null;
  const existed = !target.createNew && fs.existsSync(target.filePath);
  const originalContent = existed ? fs.readFileSync(target.filePath, 'utf8') : '';
  const patched = target.format === 'yaml'
    ? applyProfileToYaml(originalContent, rawProfile)
    : applyProfileToProperties(originalContent, rawProfile);

  if (existed && patched === originalContent) {
    return { filePath: target.filePath, format: target.format, changed: false, originalContent, existed };
  }
  fs.writeFileSync(target.filePath, patched, 'utf8');
  return { filePath: target.filePath, format: target.format, changed: true, originalContent, existed };
}

function restoreBakedProfile(record) {
  if (!record || !record.changed || !record.filePath) return false;
  try {
    if (record.existed) {
      fs.writeFileSync(record.filePath, record.originalContent, 'utf8');
    } else if (fs.existsSync(record.filePath)) {
      fs.unlinkSync(record.filePath);
    }
    return true;
  } catch {
    return false;
  }
}

function verifyEmbeddedActiveProfile(archiveConfigs, expectedProfile) {
  const cleanExp = sanitizeProfile(expectedProfile);
  if (!cleanExp) return { verified: false, foundProfile: '' };
  for (const cfg of archiveConfigs || []) {
    if (!/(?:^|\/)application\.(?:properties|ya?ml)$/i.test(cfg.name || '')) continue;
    const text = String(cfg.content || '');
    for (const rawLine of text.split(/\r?\n/)) {
      const t = rawLine.trim();
      if (!t || t.startsWith('#')) continue;
      const mp = t.match(/^spring\.profiles\.active\s*[:=]\s*['"]?([A-Za-z0-9._-]+)['"]?/i);
      if (mp) return { verified: mp[1].toLowerCase() === cleanExp.toLowerCase(), foundProfile: mp[1], file: cfg.name };
      const my = t.match(/^active\s*:\s*['"]?([A-Za-z0-9._-]+)['"]?/i);
      if (my) return { verified: my[1].toLowerCase() === cleanExp.toLowerCase(), foundProfile: my[1], file: cfg.name };
    }
  }
  return { verified: false, foundProfile: '' };
}

module.exports = {
  applyProfileToProperties,
  applyProfileToYaml,
  findBaseSpringConfig,
  prepareBakedProfile,
  restoreBakedProfile,
  verifyEmbeddedActiveProfile,
};
