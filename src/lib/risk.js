// What a shared item can do on your machine without asking you. Shown before you install it.
import { parseFrontmatter } from './frontmatter.js';
import { RISKY_FIELDS, SAFE_PERMISSION_MODES } from './policy.js';
import { mainFile } from './merge.js';
import { oneLine, listSome } from './logger.js';

const SCRIPT = /\.(sh|bash|zsh|fish|command|py|[cm]?[jt]s|rb|pl|php|lua|ps1|bat|cmd|applescript|scpt)$/i;
const TEXT = /\.(md|txt|json|ya?ml|csv|html|css|svg|png|jpe?g|pdf)$/i;

const isScript = (rel, buf) => SCRIPT.test(rel) || buf.toString('latin1', 0, 2) === '#!' || (buf.exec && !TEXT.test(rel));

// Every "command" in a hooks block, at any depth.
const commandsIn = (value) => (value && typeof value === 'object'
  ? Object.entries(value).flatMap(([key, v]) => (key === 'command' ? [String(v)] : commandsIn(v)))
  : []);

function read(snap, kind) {
  const text = mainFile(snap, kind)?.toString('utf8') || '';
  try {
    const { data, content } = parseFrontmatter(text);
    // Claude Code runs !`command` and ```! blocks when it loads a skill.
    const onLoad = kind.kind === 'skill' ? content.match(/(?<=^|\s)!`[^`\n]+`|^```!\n[\s\S]*?^```/gm) || [] : [];
    return { data: data || {}, onLoad };
  } catch {
    return { data: {}, onLoad: [] };
  }
}

// `before` is your copy: a risk that it already has in the same form is left out.
export function risksOf(snap, kind, before = {}) {
  const now = read(snap, kind);
  const old = read(before, kind);
  const risks = [];
  const add = (type, detail) => risks.push({ type, detail: oneLine(detail) });

  for (const field of [...RISKY_FIELDS, 'allowed-tools']) {
    const value = now.data[field];
    if (!value || JSON.stringify(value) === JSON.stringify(old.data[field])) continue;
    if (field === 'permissionMode' && SAFE_PERMISSION_MODES.has(String(value))) continue;
    if (field === 'hooks') add(field, `runs without asking: ${listSome(commandsIn(value), 3) || Object.keys(value).join(', ')}`);
    else if (field === 'mcpServers') add(field, `starts: ${JSON.stringify(value)}`);
    else if (field === 'permissionMode') add(field, `works in permission mode ${value}`);
    else add(field, `uses without asking: ${Array.isArray(value) ? value.join(', ') : value}`);
  }
  const onLoad = now.onLoad.filter(c => !old.onLoad.includes(c));
  if (onLoad.length > 0) add('commands on load', `runs when the skill loads: ${listSome(onLoad, 3)}`);
  const scripts = Object.keys(snap).filter(rel => isScript(rel, snap[rel]) && !before[rel]?.equals(snap[rel]));
  if (scripts.length > 0) add('scripts', listSome(scripts, 5));
  return risks;
}
