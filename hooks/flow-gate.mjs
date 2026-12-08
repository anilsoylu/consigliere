#!/usr/bin/env node
// PreToolUse(Bash|Skill|Edit|Write|MultiEdit) + PostToolUse(Bash) + UserPromptSubmit +
// SessionStart: the checkpoints of the delivery flow, enforced where a tool call makes them
// visible. Users here do not name skills, so every deny and every context line is addressed to
// the model and names the skill to run; none hands the user a command.
//   commit      -> commit-gate ran since the last commit (code files only)
//   pr create   -> a cpr/clean/pr-update/pr-ready ran on this branch
//   pr merge    -> review ran since the last merge
//   edit        -> the project has the kickoff block in its CLAUDE.md
//   session     -> kickoff reminder, and the next unticked task of the newest plan
// Markers are plain files in a per-user temp dir (null when it cannot be trusted: no gate then). Anything unparseable, and any machine without git,
// fails OPEN: a false positive blocks work no rewrite can unblock.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cfgDir, git, isBudgeted, stateDir } from './config-dir.mjs';

let payload = {};
try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { process.exit(0); }
if (!payload || typeof payload !== 'object') process.exit(0);
const cfg = cfgDir();
const cwd = payload.cwd || process.cwd();
const hasSkill = (name) => fs.existsSync(path.join(cfg, 'skills', name, 'SKILL.md'));
const toplevel = (dir) => git(dir, 'rev-parse', '--show-toplevel');
const branchOf = (dir) => git(dir, 'symbolic-ref', '-q', '--short', 'HEAD') || 'HEAD';

// Skill name -> marker kind. Only the chain skills open the PR gate: optimize and perf run
// before it, and the flow still requires /clean after them.
const KIND = { 'commit-gate': 'gate', review: 'review', cpr: 'handoff', clean: 'handoff', 'pr-update': 'handoff', 'pr-ready': 'handoff' };
const marker = (kind, top, branch = '') => {
  const dir = stateDir();
  return dir && path.join(dir, `consigliere-flow-${kind}-${crypto.createHash('sha1').update(`${top}\0${branch}`).digest('hex').slice(0, 16)}.flag`);
};
const rm = (file) => { try { fs.rmSync(file, { force: true }); } catch { /* best effort */ } };
const missing = (file) => file !== null && !fs.existsSync(file);

// Said on every deny: a model that hunts for another route past a checkpoint is the failure.
const NO_ROUTE = ' This is a checkpoint, not an error: do not work around it with another command or tool, and do not edit hooks or settings. Take the step named above, then retry.';
function deny(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason + NO_ROUTE },
  }));
  process.exit(0);
}

const KICKOFF = '<!-- kickoff:begin -->';
const needsKickoff = (top) => {
  if (!top || !hasSkill('kickoff')) return false;
  try { return !fs.readFileSync(path.join(top, 'CLAUDE.md'), 'utf8').includes(KICKOFF); } catch { return true; }
};

// The first unticked task of the newest plan that still has one (plans are numbered NNN-*.md).
function nextPlanTask(top) {
  const dir = path.join(top, 'plans');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => /\.md$/.test(n)).sort().reverse(); } catch { return null; }
  for (const name of names) {
    const task = fs.readFileSync(path.join(dir, name), 'utf8').match(/^\s*[-*] \[ \] (.+)$/m);
    if (task) return { name, task: task[1].trim() };
  }
  return null;
}

if (payload.hook_event_name === 'SessionStart') {
  if (!['startup', 'clear', 'resume', 'compact'].includes(payload.source)) process.exit(0);
  const top = toplevel(cwd);
  if (!top) process.exit(0);
  const lines = [];
  if (needsKickoff(top)) lines.push('This project has no kickoff block in its CLAUDE.md yet: run the kickoff skill before the first change.');
  const next = nextPlanTask(top);
  if (next) lines.push(`Unfinished plan plans/${next.name}. Next task: ${next.task}. Continue with it, and tick it in the plan file when it is done.`);
  if (lines.length) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: lines.join('\n') } }));
  }
  process.exit(0);
}

// A skill is marked when the model invokes the Skill tool (tool_input.skill; name/command as
// fallbacks for older payloads) and when the user types the slash command, which reaches
// hooks only as a UserPromptSubmit prompt carrying <command-name>/x</command-name>.
const mark = (name) => {
  const kind = KIND[String(name).replace(/^\//, '').split(':').pop()];
  const top = toplevel(cwd);
  if (!kind || !top) return;
  try { fs.writeFileSync(marker(kind, top, kind === 'handoff' ? branchOf(cwd) : ''), ''); } catch { /* reported by the deny that follows */ }
};
if (payload.tool_name === 'Skill') {
  mark(payload.tool_input?.skill ?? payload.tool_input?.name ?? payload.tool_input?.command ?? '');
  process.exit(0);
}
if (typeof payload.prompt === 'string' && payload.prompt !== '') {
  for (const name of Object.keys(KIND)) {
    if (new RegExp(`(?:<command-name>|^\\s*)/(?:[\\w-]+:)?${name}(?![\\w-])`).test(payload.prompt)) mark(name);
  }
  process.exit(0);
}

// The shell-position prefix keeps a PR body that mentions `git commit` inside a heredoc from
// reading as one. One -C is allowed before the subcommand.
const AT = '(?:^|[;&|\\n]|\\$\\()\\s*';
const COMMIT = new RegExp(`${AT}git\\s+(?:-C\\s+(\\S+)\\s+)?commit\\b`);
const GH = new RegExp(`${AT}gh\\s+pr\\s+(create|merge)\\b`);

// `cd /other && git commit` moves the repo out from under payload.cwd: the last cd before the
// command wins, then -C.
function dirOf(cmd, index, flagDir) {
  let dir = (flagDir || '').replace(/^['"]|['"]$/g, '');
  if (!dir) {
    const last = [...cmd.slice(0, index).matchAll(/\bcd\s+(?:"([^"]+)"|'([^']+)'|(\S+))/g)].at(-1);
    dir = last ? (last[1] ?? last[2] ?? last[3]) : '';
  }
  return dir ? path.resolve(cwd, dir) : cwd;
}

if (payload.hook_event_name === 'PostToolUse') {
  const cmd = (payload.tool_name === 'Bash' && payload.tool_input?.command) || '';
  // Cleared on the Post event and on exit_code, so a denied or failed command does not
  // consume the marker and can be retried.
  if (!cmd || Number(payload.tool_response?.exit_code ?? 0) !== 0) process.exit(0);
  const commit = cmd.match(COMMIT);
  if (commit) {
    const top = toplevel(dirOf(cmd, commit.index, commit[1]));
    if (top) rm(marker('gate', top));
  }
  const gh = cmd.match(GH);
  if (gh) {
    const dir = dirOf(cmd, gh.index);
    const top = toplevel(dir);
    if (top) rm(gh[1] === 'create' ? marker('handoff', top, branchOf(dir)) : marker('review', top));
  }
  process.exit(0);
}

// Edits: a project that has not been through kickoff gets it before the root's first code change.
if (['Edit', 'MultiEdit', 'Write'].includes(payload.tool_name)) {
  const file = payload.tool_input?.file_path;
  if (typeof payload.agent_id === 'string' && payload.agent_id) process.exit(0);
  if (typeof file !== 'string' || !isBudgeted(file)) process.exit(0);
  let dir = path.dirname(path.resolve(cwd, file));
  while (!fs.existsSync(dir) && dir !== path.dirname(dir)) dir = path.dirname(dir);
  if (needsKickoff(toplevel(dir))) {
    deny('This project is not set up yet: run the kickoff skill first (it only edits CLAUDE.md and AGENTS.md and installs nothing destructive), then retry this edit.');
  }
  process.exit(0);
}

const cmd = (payload.tool_name === 'Bash' && payload.tool_input?.command) || '';
if (!cmd) process.exit(0);

// Outward commands stay in the root: a named subagent's transcript holds only its brief, so the
// auto-mode classifier denies these more often there. A fork carries the user's request and passes.
const NAMED = ['worker', 'tester', 'explorer', 'reader', 'researcher', 'writer', 'reviewer', 'general-purpose', 'Explore', 'Plan'];
const OUTWARD = new RegExp(`${AT}(?:git\\s+(?:-C\\s+\\S+\\s+)?push|gh\\s+(?:pr\\s+(?:create|merge|ready)|release\\s+create))\\b`);
if (typeof payload.agent_id === 'string' && payload.agent_id && NAMED.includes(payload.agent_type) && OUTWARD.test(cmd)) {
  deny('A named subagent does not push, open, ready or merge a PR, or cut a release: finish the local work and report back, and the root (or a fork, which carries the user\'s request) runs that step.');
}

const commit = cmd.match(COMMIT);
if (commit && hasSkill('commit-gate')) {
  const dir = dirOf(cmd, commit.index, commit[1]);
  const top = toplevel(dir);
  if (top && missing(marker('gate', top))) {
    // What the commit would contain: staged files, plus tracked changes under -a, plus
    // anything a `git add` earlier in the same command is about to stage.
    const args = cmd.slice(commit.index).split(/[;&|\n]/)[0].replace(/"[^"]*"|'[^']*'/g, ' ');
    const names = git(dir, 'diff', '--cached', '--name-only').split('\n');
    if (/(?:^|\s)(?:-[a-zA-Z]*a[a-zA-Z]*|--all)(?=\s|$)/.test(args)) names.push(...git(dir, 'diff', '--name-only').split('\n'));
    if (/\bgit\s+(?:-C\s+\S+\s+)?add\b/.test(cmd.slice(0, commit.index))) {
      names.push(...git(dir, 'diff', '--name-only').split('\n'), ...git(dir, 'ls-files', '--others', '--exclude-standard').split('\n'));
    }
    if (names.some((n) => n && !/\.mdx?$/i.test(n))) {
      deny('This commit includes code and the commit-gate skill has not run on this diff since the last commit. Run the commit-gate skill on it first (dev-flow runs it in a worker), then commit.');
    }
  }
}

const gh = cmd.match(GH);
if (gh) {
  const dir = dirOf(cmd, gh.index);
  const top = toplevel(dir);
  if (top && gh[1] === 'create' && hasSkill('clean') && missing(marker('handoff', top, branchOf(dir)))) {
    deny('No handoff skill has run on this branch. Run the cpr skill (it cleans the diff, then opens the pull request) before creating the PR; clean, pr-update or pr-ready also open this gate.');
  }
  if (top && gh[1] === 'merge' && hasSkill('review') && missing(marker('review', top))) {
    deny('The review skill has not run since the last merge. Run the review skill on this branch first, then merge.');
  }
}
