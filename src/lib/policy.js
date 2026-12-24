import fs from 'fs-extra';
import { join } from 'node:path';
import { REPO_DIR, POLICY_FILENAME } from './paths.js';
import { SkillSyncError } from './errors.js';

// Frontmatter fields that let a subagent run code or skip permission prompts on every
// machine that pulls it. Refused unless the repo policy lists them in agents.allowFields.
export const RISKY_FIELDS = ['hooks', 'mcpServers', 'permissionMode'];
export const SAFE_PERMISSION_MODES = new Set(['default', 'manual', 'plan']);

function assertStringArray(value, key) {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string' || !v.trim())) {
    throw new SkillSyncError(
      `${POLICY_FILENAME}: "agents.${key}" must be an array of non-empty strings.`,
      'Fix the policy file in the shared repo.'
    );
  }
}

// Returns the parsed policy, or null when the repo has no policy file.
// A policy file that exists but cannot be parsed fails closed.
export async function readPolicy(repoDir = REPO_DIR) {
  const file = join(repoDir, POLICY_FILENAME);
  if (!await fs.pathExists(file)) return null;
  let policy;
  try {
    policy = await fs.readJson(file);
  } catch (err) {
    throw new SkillSyncError(
      `${POLICY_FILENAME} in the shared repo is not valid JSON: ${err.message}`,
      'Fix the policy file. Subagents are refused until it parses.'
    );
  }
  const agents = policy?.agents;
  if (agents !== undefined && (typeof agents !== 'object' || agents === null || Array.isArray(agents))) {
    throw new SkillSyncError(`${POLICY_FILENAME}: "agents" must be an object.`, 'Fix the policy file in the shared repo.');
  }
  for (const key of ['allowedTools', 'deniedTools', 'allowFields']) {
    assertStringArray(agents?.[key], key);
  }
  return policy;
}

function globToRegex(pattern) {
  const escaped = pattern.trim().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

// "Bash(git push *)" is checked as both the full string and its base name "Bash".
function matches(tool, pattern) {
  const re = globToRegex(pattern);
  const base = tool.split('(')[0].trim();
  return re.test(tool) || re.test(base);
}

// Tools can be a comma-separated string or a YAML list. Omitted = null (inherits all).
export function parseTools(value) {
  if (value === undefined || value === null) return null;
  const list = Array.isArray(value) ? value.map(String) : String(value).split(',');
  return list.map(t => t.trim()).filter(Boolean);
}

// Returns a list of human-readable violations for one subagent's frontmatter.
export function checkAgentPolicy(data, policy) {
  const violations = [];
  const rules = policy?.agents || {};
  const allowFields = new Set(rules.allowFields || []);

  for (const field of RISKY_FIELDS) {
    if (data[field] === undefined || data[field] === null || allowFields.has(field)) continue;
    if (field === 'permissionMode' && SAFE_PERMISSION_MODES.has(String(data[field]))) continue;
    const shown = field === 'permissionMode' ? `permissionMode: ${data[field]}` : `"${field}"`;
    violations.push(`${shown} is not allowed in shared subagents (it runs code or skips permission prompts on every machine that pulls it). Allow it with "allowFields": ["${field}"] in ${POLICY_FILENAME}.`);
  }

  const allowed = rules.allowedTools;
  const denied = rules.deniedTools || [];
  if (!allowed && denied.length === 0) return violations;

  const tools = parseTools(data.tools);
  if (tools === null) {
    violations.push(`no "tools" list: the subagent inherits every tool, including ones the policy restricts. List its tools explicitly.`);
    return violations;
  }

  for (const tool of tools) {
    const deny = denied.find(p => matches(tool, p));
    if (deny) {
      violations.push(`tool "${tool}" is denied by policy (matches "${deny}").`);
      continue;
    }
    if (allowed && !allowed.some(p => matches(tool, p))) {
      violations.push(`tool "${tool}" is not in the policy's allowedTools.`);
    }
  }
  return violations;
}
