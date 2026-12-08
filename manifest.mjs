// What Consigliere installs and where it looks for its dependencies.
// install.mjs, uninstall.mjs, and doctor.mjs all read this, so the three cannot drift.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

// Releases are `git tag v<VERSION>`; update-check.mjs and doctor.mjs both compare against
// that tag list, so bumping this without tagging makes an installed copy look ahead of
// upstream. Only vN.N.N sorts. The version is the Claude Code release this copy was last
// tuned and tested against, so a version names where the work stopped. Tags before
// v2.1.339 used their own numbering and were removed.
export const VERSION = '2.1.339';
export const STATE_FILE = '.consigliere-state.json';

// Every file under dir as a sorted, forward-slash path relative to it; none when dir is
// absent. Bytecode caches and Finder litter are never part of a skill.
export function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__pycache__' || entry.name === '.DS_Store' || entry.name.endsWith('.pyc')) continue;
    if (entry.isDirectory()) out.push(...walk(path.join(dir, entry.name)).map((f) => `${entry.name}/${f}`));
    else out.push(entry.name);
  }
  return out.sort();
}

// The skills this clone ships, as skill → files relative to its directory. skills/ is
// synced from famiglia (scripts/sync-famiglia.mjs) plus consig-upgrade, so nothing here
// names a skill: a new one needs no change to the installer, the uninstaller or the doctor.
export function skillFiles(repo) {
  const root = path.join(repo, 'skills');
  const skills = {};
  if (!fs.existsSync(root)) return skills;
  for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.isDirectory()) skills[entry.name] = walk(path.join(root, entry.name));
  }
  return skills;
}

export const HOOK_FILES = [
  // First, and with no HOOK_ENTRIES line of its own: a module the hooks import rather than a
  // hook, and copying it after its importers leaves an upgrade window where an import throws.
  'config-dir.mjs',
  'orchestrator-gate.mjs', 'flow-gate.mjs', 'commit-language.mjs', 'comment-ratio.mjs', 'update-check.mjs',
];
// Files an earlier version installed and this one does not. Dropping a name from
// HOOK_FILES alone leaves an orphan nothing removes and doctor no longer looks at, so
// install.mjs deletes these and uninstall.mjs sweeps them.
export const OBSOLETE_HOOK_FILES = [
  'review-tier.sh', 'advisor-inject.mjs', 'advisor-mark.mjs', 'advisor-gate.mjs', 'approval.mjs',
  'read-gate.mjs', 'git-discipline.mjs', 'review-tier.mjs', 'plan-capture.mjs',
];
// Same reason, for the other two directories: the advisor loop and the workflow rule, which
// famiglia's flow skills replaced.
export const OBSOLETE_AGENT_FILES = ['advisor.md'];
export const OBSOLETE_RULE_FILES = ['advisor-executor.md', 'workflow.md'];
export const DEFAULT_RULES = ['orchestrator.md', 'coding-discipline.md'];

// The seven roles, as subagent definitions, synced from famiglia; `fork` is built in.
// orchestrator-gate.mjs blocks the root's source edits and names these roles as the way
// through, so a gate installed without the agents is a lock with no key. Same
// missing/modified treatment as a hook.
export const AGENT_FILES = ['worker.md', 'tester.md', 'explorer.md', 'reader.md', 'researcher.md', 'writer.md', 'reviewer.md'];

// famiglia's guard and stop hooks: Python, kept apart from the Node hooks in hooks/famiglia/
// both here and in the config dir, which is where its /kickoff skill looks for them.
// [event, matcher, script, args] — registered with the interpreter install.mjs resolved.
export const FAMIGLIA_HOOKS = [
  ['PreToolUse', 'Bash', 'guard.py', ''],
  ['Stop', null, 'stop-check.py', '--enforce'],
];
export const FAMIGLIA_HOOK_FILES = FAMIGLIA_HOOKS.map(([, , script]) => script);
// the path fragment famiglia's install-hooks.py looks for to call a handler "already installed"
export const famigliaMarker = (script) => `hooks/famiglia/${script}`;

// The environment this loop is tuned against. install.mjs fills in any key that is
// absent and never overwrites one you already set; doctor.mjs reports the gaps.
// Claude Code reads env at startup, so these take effect on the next `claude`.
export const RECOMMENDED_ENV = {
  // Only a default for subagents that name no model: each agent file's own `model:` wins.
  CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet',
};
// Skills that are not about code. Name-only keeps their name in the skill list but their
// description out of every session's context.
const NON_CODE_SKILLS = [
  'ai-seo', 'analytics', 'competitors', 'content-strategy', 'copywriting', 'cro', 'lead-magnets',
  'link-building', 'programmatic-seo', 'schema', 'seo-audit', 'site-architecture', 'seo-agency',
  'product-growth-audit', 'onboarding-optimization', 'almost-paid',
];
export const RECOMMENDED_SETTINGS = {
  // No Co-Authored-By trailer and no "Generated with" line: replaces includeCoAuthoredBy,
  // which Claude Code deprecated in favour of this.
  attribution: { commit: '', pr: '' },
  // Skills and plugins synced from claude.ai would land beside the installed set unreviewed.
  syncClaudeAiSkills: false,
  syncClaudeAiPlugins: false,
  // The root decides and delegates and spends more tokens than any role, so it runs the
  // strongest model; the alias follows the newest Opus. Filled only when you have no value.
  model: 'opus',
  // A subagent's prompt is cached for 5 minutes by default, which a delegation that waits
  // on a sibling routinely outlives; re-delegating to the same agent then pays full price.
  subagentPromptCacheTtl: '1h',
  // Merged per skill name, so a skill you already set keeps your value.
  skillOverrides: Object.fromEntries(NON_CODE_SKILLS.map((name) => [name, 'name-only'])),
};

// Auto mode denies push, merge and tag from workers without these; opt-in via --with-release-permissions.
export const RELEASE_PERMISSIONS = [
  'Bash(git push:*)',
  'Bash(git tag:*)',
  'Bash(gh pr create:*)',
  'Bash(gh pr ready:*)',
  'Bash(gh pr edit:*)',
  'Bash(gh pr merge:*)',
  'Bash(gh pr reopen:*)',
  'Bash(gh release create:*)',
];

// [event, matcher, script] — matcher null means the block carries no matcher.
// orchestrator-gate and comment-ratio register unconditionally but self-gate at runtime on
// the rule file they enforce (orchestrator.md / coding-discipline.md), so a default install
// carries them inert rather than the installer growing per-flag entry bookkeeping.
export const HOOK_ENTRIES = [
  ['PreToolUse', 'Edit|Write|MultiEdit', 'orchestrator-gate.mjs'],
  ['PreToolUse', 'Bash', 'flow-gate.mjs'],
  ['PreToolUse', 'Skill', 'flow-gate.mjs'],
  ['PreToolUse', 'Edit|Write|MultiEdit', 'flow-gate.mjs'],
  ['PostToolUse', 'Bash', 'flow-gate.mjs'],
  ['UserPromptSubmit', null, 'flow-gate.mjs'],
  ['SessionStart', null, 'flow-gate.mjs'],
  ['PreToolUse', 'Bash', 'commit-language.mjs'],
  ['PostToolUse', 'Edit|Write|MultiEdit', 'comment-ratio.mjs'],
  ['SessionStart', null, 'update-check.mjs'],
];

export { cfgDir as claudeDir } from './hooks/config-dir.mjs';

// the exact command the installer writes into settings.json
export function hookCommand(hooksDir, script) {
  return `node "${path.join(hooksDir, script)}"`;
}

// The same shape famiglia's install-hooks.py writes: shell-quoted when needed, and forward
// slashes so that script's `hooks/famiglia/<name>` check recognises the entry on Windows too.
const shellQuote = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'"'"'`)}'`);
export function famigliaCommand(python, hooksDir, script, args = '') {
  const posix = (p) => p.replace(/\\/g, '/');
  return `${shellQuote(posix(python))} ${shellQuote(posix(path.join(hooksDir, 'famiglia', script)))}${args ? ` ${args}` : ''}`;
}

// guard.py and stop-check.py use str.removeprefix/removesuffix, which 3.8 lacks: there they
// raise, the hooks catch everything and exit 0, and the guard silently does nothing.
export const MIN_PYTHON = [3, 9];
export const pythonAtLeast = (version) => {
  const [major, minor] = String(version).trim().split('.').map(Number);
  return major > MIN_PYTHON[0] || (major === MIN_PYTHON[0] && minor >= MIN_PYTHON[1]);
};

// Absolute path of a Python >= MIN_PYTHON, or null. Asked of the interpreter itself, so a
// Windows Store stub that exits non-zero, or an old 2.x `python`, is skipped rather than
// trusted. `run` is injectable so the version gate is testable without an old interpreter.
export function findPython(env = process.env, run = execFileSync) {
  const candidates = [['python3'], ['python'], ...(process.platform === 'win32' ? [['py', '-3']] : [])];
  for (const [command, ...prefix] of candidates) {
    try {
      const [executable, version] = run(command, [...prefix, '-c', 'import sys; print(sys.executable); print("%d.%d" % sys.version_info[:2])'], {
        env, encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'],
      }).trim().split(/\r?\n/);
      if (executable && pythonAtLeast(version)) return executable;
    } catch {}
  }
  return null;
}

// The interpreter a registered famiglia hook command starts with, undoing famigliaCommand's quoting.
export function interpreterOf(command) {
  const quoted = String(command).match(/^'((?:[^']|'"'"')*)'/);
  return quoted ? quoted[1].replace(/'"'"'/g, "'") : String(command).trim().split(/\s+/)[0];
}

// git's blob hash: what LEGACY_2X_FILES holds, and what the state file records per file, so
// "is this still the file we installed?" is one comparison for both.
export const blobHash = (buf) => crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');

// Delete a file, then the directories that leaves empty: up to the first one that still holds
// something, and never past the base directories, which are the harness's own.
export function removeAndPrune(file, baseDirs) {
  fs.rmSync(file);
  for (let dir = path.dirname(file); !baseDirs.includes(dir); dir = path.dirname(dir)) {
    try { fs.rmdirSync(dir); } catch { break; }
  }
}
