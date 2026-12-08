#!/usr/bin/env node
// PreToolUse(Edit|MultiEdit|Write): the root session may make small edits itself and hands
// anything bigger to a `worker`. Two budgets: a change of at most MAX_LINES lines per call, and
// at most MAX_FILES distinct code/config files per commit. agent_id is present only when a hook
// fires inside a subagent, so its absence identifies the root's own thread — which is why this
// cannot be a permissions.deny rule: those apply to workers too. The field belongs to Claude
// Code, not to this repo; `node doctor.mjs --probe` verifies it against the installed build.
import fs from 'node:fs';
import path from 'node:path';
import { cfgDir, git, canon, isBudgeted, stateDir } from './config-dir.mjs';

const MAX_LINES = 40;
const MAX_FILES = 2;

function deny(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `${reason} This is past the small-edit limit for the main thread. `
        + 'The one next step: brief a `worker` subagent with the goal, the files, the rules it must '
        + 'follow and the done-criteria, then read its `git diff`. Do not write the change another '
        + 'way (no Bash, heredoc or sed) and do not edit hooks or settings; do not ask the user to run anything.',
    },
  }));
  process.exit(0);
}

// Deleting the rule this enforces is how you turn the gate off.
if (!fs.existsSync(path.join(cfgDir(), 'rules', 'orchestrator.md'))) process.exit(0);

let payload = {};
try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { process.exit(0); }

// Typed, not truthy: a field that changed shape must not read as a subagent.
if (typeof payload.agent_id === 'string' && payload.agent_id) process.exit(0);

const input = payload.tool_input || {};
const file = input.file_path;
if (!['Edit', 'MultiEdit', 'Write'].includes(payload.tool_name) || typeof file !== 'string' || !isBudgeted(file)) process.exit(0);

const lines = (s) => (typeof s === 'string' && s ? s.replace(/\n$/, '').split('\n').length : 0);
const editLines = (e) => Math.max(lines(e?.old_string), lines(e?.new_string));
const changed = payload.tool_name === 'Write' ? lines(input.content)
  : payload.tool_name === 'MultiEdit' ? (input.edits || []).reduce((n, e) => n + editLines(e), 0)
    : editLines(input);
if (changed > MAX_LINES) deny(`This edit changes ${changed} lines (limit ${MAX_LINES}).`);

// State is keyed by session and resets when the repo's HEAD moves, i.e. after a commit. The
// nearest existing parent stands in for a file that is not created yet.
let dir = path.dirname(canon(file));
while (!fs.existsSync(dir) && dir !== path.dirname(dir)) dir = path.dirname(dir);
const head = git(dir, 'rev-parse', 'HEAD');
const stateRoot = stateDir();
const stateFile = stateRoot && path.join(stateRoot, `consigliere-edits-${String(payload.session_id || 'default').replace(/[^\w.-]/g, '_')}.json`);
let state = { head, files: [] };
try {
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  if (saved.head === head && Array.isArray(saved.files)) state = saved;
} catch { /* first edit of the session */ }

const key = canon(file);
if (!state.files.includes(key)) {
  if (state.files.length >= MAX_FILES) deny(`This session already edited ${MAX_FILES} code files since the last commit.`);
  state.files.push(key);
}
try { fs.writeFileSync(stateFile, JSON.stringify(state)); } catch { /* an unwritable temp dir must not block work */ }
