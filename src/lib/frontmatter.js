import fs from 'fs-extra';
import matter from 'gray-matter';
import semver from 'semver';

// gray-matter ships a `javascript` engine that runs eval() on `---js` frontmatter.
// Skills and subagents come from a shared repo we treat as untrusted, so disable it:
// only YAML/JSON frontmatter is allowed. The `js` tag aliases to `javascript`, so one
// override covers both.
const SAFE_MATTER_OPTIONS = {
  engines: {
    javascript: () => {
      throw new Error('JavaScript front matter is not allowed.');
    },
  },
};

export function parseFrontmatter(raw) {
  return matter(raw, SAFE_MATTER_OPTIONS);
}

// YAML turns an unquoted 2026-12-24 into a Date.
export function isoDate(value) {
  if (!value) return new Date().toISOString().slice(0, 10);
  return value instanceof Date && !Number.isNaN(value.getTime())
    ? value.toISOString().slice(0, 10)
    : String(value).split('T')[0];
}

// Top-level keys only: an indented `date:` belongs to another key or to a text block.
function setOrAppendKey(lines, key, newValue) {
  const keyRegex = new RegExp(`^(${key}:\\s*)(['"]?)([^'"\\n]*?)\\2(\\s*)$`);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(keyRegex);
    if (m) {
      lines[i] = `${m[1]}${m[2]}${newValue}${m[2]}${m[4]}`;
      return { found: true, lines };
    }
  }
  lines.push(`${key}: ${newValue}`);
  return { found: false, lines };
}

function readKey(lines, key) {
  const keyRegex = new RegExp(`^${key}:\\s*(['"]?)([^'"\\n]*?)\\1\\s*$`);
  for (const line of lines) {
    const m = line.match(keyRegex);
    if (m) return m[2].trim();
  }
  return null;
}

// Set the `version:` key in a markdown file's frontmatter (no-op without frontmatter).
export function setFileVersion(filePath, version) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const m = raw.match(/^(---\r?\n)([\s\S]*?)(\r?\n---\r?\n?)/);
  if (!m) return;
  const lines = m[2].split('\n');
  setOrAppendKey(lines, 'version', version);
  fs.writeFileSync(filePath, m[1] + lines.join('\n') + m[3] + raw.slice(m[0].length));
}

// Bump the `version:` key (and set `date:`) in the frontmatter of one markdown file.
export function bumpFileVersion(filePath, level = 'patch', { updateDate = true } = {}) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const fmMatch = raw.match(/^(---\r?\n)([\s\S]*?)(\r?\n---\r?\n?)/);

  const today = new Date().toISOString().slice(0, 10);

  if (!fmMatch) {
    const newVersion = '0.0.1';
    const dateLine = updateDate ? `\ndate: ${today}` : '';
    const fm = `---\nversion: ${newVersion}${dateLine}\n---\n\n`;
    fs.writeFileSync(filePath, fm + raw);
    return { oldVersion: null, newVersion };
  }

  const fmHeader = fmMatch[1];
  const fmBody = fmMatch[2];
  const fmFooter = fmMatch[3];
  const body = raw.slice(fmMatch[0].length);

  const lines = fmBody.split('\n');
  const currentVersion = readKey(lines, 'version');

  let newVersion;
  if (currentVersion) {
    const coerced = semver.valid(currentVersion) || (semver.coerce(currentVersion) || {}).version;
    if (!coerced) {
      newVersion = '0.0.1';
    } else if (level === 'none') {
      newVersion = coerced;
    } else {
      newVersion = semver.inc(coerced, level);
    }
  } else {
    newVersion = '0.0.1';
  }

  setOrAppendKey(lines, 'version', newVersion);
  if (updateDate) {
    setOrAppendKey(lines, 'date', today);
  }

  const newFm = fmHeader + lines.join('\n') + fmFooter;
  fs.writeFileSync(filePath, newFm + body);

  return { oldVersion: currentVersion, newVersion };
}

export function versionWarning(version) {
  if (!version) return null;
  const versionStr = String(version);
  const coerced = semver.valid(versionStr) || (semver.coerce(versionStr) || {}).version;
  return coerced ? null : `"version: ${versionStr}" is not a valid semver. Auto-bump may behave oddly.`;
}
