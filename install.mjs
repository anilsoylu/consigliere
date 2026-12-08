#!/usr/bin/env node
// Consigliere installer — OS-agnostic (macOS / Linux / Windows).
// Copies famiglia's skills, the seven subagents, the hooks (Node ones, and famiglia's Python
// guard and stop hooks) and the rules into $CLAUDE_CONFIG_DIR (default ~/.claude), and
// idempotently merges the hook entries into settings.json (never clobbers your existing hooks).
// Safe to re-run: a second run changes nothing. Backs up any file it edits, and removes the
// files an earlier version installed that this one no longer ships.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { VERSION, STATE_FILE, HOOK_FILES, OBSOLETE_HOOK_FILES, OBSOLETE_AGENT_FILES, OBSOLETE_RULE_FILES, AGENT_FILES, DEFAULT_RULES, HOOK_ENTRIES, FAMIGLIA_HOOKS, FAMIGLIA_HOOK_FILES, RELEASE_PERMISSIONS, RECOMMENDED_ENV, RECOMMENDED_SETTINGS, claudeDir, hookCommand, famigliaCommand, famigliaMarker, findPython, skillFiles } from './manifest.mjs';
import { LEGACY_2X_FILES } from './legacy-2x-files.mjs';

const REPO = path.dirname(fileURLToPath(import.meta.url));
const CLAUDE = claudeDir();
const HOOKS = path.join(CLAUDE, 'hooks');
const RULES = path.join(CLAUDE, 'rules');
const AGENTS = path.join(CLAUDE, 'agents');
const SKILLS = path.join(CLAUDE, 'skills');
const SETTINGS = path.join(CLAUDE, 'settings.json');
const statePath = path.join(CLAUDE, STATE_FILE);

const log = (...a) => console.log('[consigliere]', ...a);
const warn = (...a) => console.warn('[consigliere] WARN:', ...a);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

let state = {};
try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch {
  // Unreadable reads exactly like a first install, so the opt-ins below silently reset to
  // whatever this one run passed. Say so, or the only trace is doctor reporting drift later.
  if (fs.existsSync(statePath)) warn(`${statePath} does not parse; treating this as a fresh install`);
}
// A path listed in state.pins is one you deliberately diverged from this repo — an upgrade
// would otherwise restore our copy over it on every run, with only a .bak to show for it.
const pinned = new Set((Array.isArray(state.pins) ? state.pins : []).map((p) => path.resolve(CLAUDE, p)));
// Opting into an optional asset is a decision, not a per-run argument: a plain
// `node install.mjs` on upgrade would otherwise skip what it installed last time and leave
// it to drift out of date. Union, so the flags only ever add — uninstall.mjs takes away.
// A flag an older version remembered and this one no longer has (--with-workflow,
// --with-merge-readiness) is dropped here without a word: there is nothing left for it to do.
const OPTIONAL_FLAGS = ['--with-release-permissions'];
const VALUE_FLAGS = ['--chat-language', '--repo-language'];
const argv = process.argv.slice(2);
const flags = OPTIONAL_FLAGS.filter((f) => (state.flags || []).includes(f) || argv.includes(f));
const withReleasePermissions = flags.includes('--with-release-permissions');
// `--flag value` and `--flag=value`
const argValue = (flag) => {
  const i = argv.findIndex((a) => a === flag || a.startsWith(`${flag}=`));
  if (i === -1) return null;
  return argv[i].includes('=') ? argv[i].slice(flag.length + 1) : (argv[i + 1] ?? null);
};
// A typo used to cost one run; now it also leaves you believing the opt-in was remembered.
for (const a of argv.filter((a) => a.startsWith('--') && !OPTIONAL_FLAGS.includes(a) && !VALUE_FLAGS.includes(a.split('=')[0]))) {
  warn(`unknown option ${a} — did you mean one of ${[...OPTIONAL_FLAGS, ...VALUE_FLAGS].join(', ')}?`);
}

// --- 1. Prerequisites, checked before anything is written ---
// famiglia's guard and stop hooks are Python. A hook whose interpreter is missing fails
// non-blocking, so the guard would vanish silently while everything looked installed: refuse
// to install at all rather than ship a safety net with a hole in it.
const python = findPython();
if (!python) {
  console.error(`[consigliere] Python 3.8 or newer was not found, so nothing was installed.

Python runs the safety hooks (they stop dangerous git and shell commands before they run)
and a few of the skills. Install it, then run node install.mjs again:
  macOS    xcode-select --install     (or download it from https://www.python.org/downloads/)
  Windows  winget install Python.Python.3.12     (or https://www.python.org/downloads/)
  Linux    your package manager, for example  sudo apt install python3  or  sudo dnf install python3`);
  process.exit(1);
}

// famiglia's /kickoff reads this profile, so it is written in the shape its profile.py writes
// (same path, keys and JSON layout) and a complete one is never asked about again.
const LANGUAGES = { en: 'English', tr: 'Turkish', de: 'German', fr: 'French', es: 'Spanish', it: 'Italian', pt: 'Portuguese', nl: 'Dutch', pl: 'Polish', ru: 'Russian', ja: 'Japanese', ko: 'Korean', zh: 'Chinese', ar: 'Arabic', hi: 'Hindi', sv: 'Swedish' };
async function ensureProfile() {
  const file = path.join(os.homedir(), '.config', 'kickoff', 'profile.json');
  let data = {};
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  if (!isObject(data)) data = {};
  const questions = [
    ['chat_language', '--chat-language', 'Language Claude replies to you in', LANGUAGES[(process.env.LANG || '').split(/[_.\-@]/)[0].toLowerCase()] || 'English'],
    ['repo_language', '--repo-language', 'Language of everything written into repos (code, comments, commits, docs)', 'English'],
  ].filter(([key]) => !data[key]);
  if (!questions.length) return;
  const interactive = process.stdin.isTTY && process.stdout.isTTY;
  const rl = interactive ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;
  for (const [key, flag, question, fallback] of questions) {
    const given = argValue(flag)?.trim();
    data[key] = given || (rl ? (await rl.question(`${question} [${fallback}]: `)).trim() || fallback : fallback);
  }
  rl?.close();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
  log(`saved ${questions.map(([key]) => `${key}=${data[key]}`).join(', ')} in ${file} (famiglia's /kickoff reads it)`);
}
await ensureProfile();

// git's blob hash: what LEGACY_2X_FILES holds, and what the state file records per file, so
// "is this still the file we installed?" is one comparison for both.
const blobHash = (buf) => crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
// Every path an earlier install placed, with the hash it placed. A state file from before
// this list existed is a 2.x install: the list generated from its last release stands in.
const previous = isObject(state.files) ? state.files : (state.version ? LEGACY_2X_FILES : {});
// This run's own record, written to the state file at the end.
const installed = {};

// Refreshed, not kept: a .bak left by an earlier install blocks the backup of the edit
// this run is about to overwrite, so the protection turns itself off after one use.
function backup(file) {
  const bak = `${file}.consigliere.bak`;
  if (!fs.existsSync(file)) return;
  fs.copyFileSync(file, bak);
  log(`backed up ${path.basename(file)} → ${path.basename(bak)}`);
}

// a file you customized is a file you meant to customize — keep a copy before overwriting.
// doctor.mjs reports the drift as meaningful; the installer must not destroy it silently.
// A file still byte-identical to what an earlier install placed is not yours, only old.
function copyAll(files, srcDir, destDir) {
  for (const f of files) {
    const src = path.join(srcDir, f);
    const dest = path.join(destDir, f);
    const rel = path.relative(CLAUDE, dest).replace(/\\/g, '/');
    const bytes = fs.readFileSync(src);
    installed[rel] = blobHash(bytes);
    if (pinned.has(path.resolve(dest))) {
      log(`kept your ${rel} — pinned in ${STATE_FILE}`);
      continue;
    }
    // per file, not once per skill: a manifest entry may be a nested path like rules/forms.md
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (fs.existsSync(dest)) {
      const current = fs.readFileSync(dest);
      if (!current.equals(bytes) && blobHash(current) !== previous[rel]) backup(dest);
    }
    fs.copyFileSync(src, dest);
  }
}

// --- 2. Copy the skills, the agents, the hooks and the rules ---
// The agents are not optional: orchestrator-gate.mjs blocks the root's source edits and
// names these roles as the way through, so a gate without them is a lock with no key.
const skills = skillFiles(REPO);
for (const [skill, files] of Object.entries(skills)) copyAll(files, path.join(REPO, 'skills', skill), path.join(SKILLS, skill));
copyAll(AGENT_FILES, path.join(REPO, 'agents'), AGENTS);
copyAll(HOOK_FILES, path.join(REPO, 'hooks'), HOOKS);
copyAll(FAMIGLIA_HOOK_FILES, path.join(REPO, 'hooks', 'famiglia'), path.join(HOOKS, 'famiglia'));
copyAll(DEFAULT_RULES, path.join(REPO, 'rules'), RULES);
// Named with the real directory rather than a literal ~/.claude: under CLAUDE_CONFIG_DIR
// the two differ, and this line is the run's only confirmation of where the files landed.
log(`copied ${Object.keys(skills).length} skills, ${AGENT_FILES.length} agents, ${HOOK_FILES.length + FAMIGLIA_HOOK_FILES.length} hook files and ${DEFAULT_RULES.length} rules into ${CLAUDE}`);

// Backed up before removal only when it differs from what an earlier install placed (its
// hash in the state file, or in LEGACY_2X_FILES for a 2.x install); unknown files always are.
for (const [dir, obsolete] of [[HOOKS, OBSOLETE_HOOK_FILES], [AGENTS, OBSOLETE_AGENT_FILES], [RULES, OBSOLETE_RULE_FILES]]) {
  for (const f of obsolete) {
    const stale = path.join(dir, f);
    if (!fs.existsSync(stale)) continue;
    const rel = path.relative(CLAUDE, stale).replace(/\\/g, '/');
    if (blobHash(fs.readFileSync(stale)) !== (previous[rel] ?? LEGACY_2X_FILES[rel])) backup(stale);
    fs.rmSync(stale);
    log(`removed ${stale} — this version no longer ships it`);
  }
}

// Whatever an earlier install placed and this one does not ship — a skill famiglia dropped,
// a file a skill renamed. Removed, and backed up first when you changed it. A skill's backup
// goes outside skills/: next to the file it would still be a directory holding a SKILL.md,
// which Claude Code loads as a skill of its own.
const BACKUPS = path.join(CLAUDE, '.consigliere-backup');
const BASE_DIRS = [SKILLS, AGENTS, HOOKS, RULES, CLAUDE];
let removedStale = 0;
for (const [rel, hash] of Object.entries(previous)) {
  const file = path.resolve(CLAUDE, rel);
  // a hand-edited state file must not be a way to delete outside the config dir
  if (rel in installed || !file.startsWith(CLAUDE + path.sep) || pinned.has(file) || !fs.existsSync(file)) continue;
  if (blobHash(fs.readFileSync(file)) !== hash) {
    if (rel.startsWith('skills/')) {
      fs.mkdirSync(path.dirname(path.join(BACKUPS, rel)), { recursive: true });
      fs.copyFileSync(file, path.join(BACKUPS, rel));
      log(`backed up ${rel} → .consigliere-backup/${rel}`);
    } else backup(file);
  }
  fs.rmSync(file);
  removedStale++;
  // up to the first directory that still holds something, never past the harness's own
  for (let dir = path.dirname(file); !BASE_DIRS.includes(dir); dir = path.dirname(dir)) {
    try { fs.rmdirSync(dir); } catch { break; }
  }
}
if (removedStale) log(`removed ${removedStale} file${removedStale === 1 ? '' : 's'} an earlier version installed and this one no longer ships`);

// --- 3. Idempotent settings.json merge (never clobbers existing hooks) ---
let settings = {};
if (fs.existsSync(SETTINGS)) {
  try { settings = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); }
  catch { warn('settings.json is not valid JSON; aborting merge. Fix it and re-run.'); process.exit(1); }
}
settings.hooks ??= {};

function ensureHook(event, matcher, script) {
  settings.hooks[event] ??= [];
  const present = settings.hooks[event].some(b =>
    (matcher ? b.matcher === matcher : !b.matcher) &&
    (b.hooks || []).some(h => (h.command || '').includes(script)));
  if (present) return false;
  let block = settings.hooks[event].find(b => (matcher ? b.matcher === matcher : !b.matcher));
  if (!block) { block = matcher ? { matcher, hooks: [] } : { hooks: [] }; settings.hooks[event].push(block); }
  block.hooks ??= [];
  block.hooks.push({ type: 'command', command: hookCommand(HOOKS, script) });
  return true;
}
// famiglia's install-hooks.py registers its handlers the same way and calls one "already
// installed" when any handler of that event runs hooks/famiglia/<script>, whatever its
// flags or matcher. Matching on that alone means a later /kickoff reports "Nothing to do"
// and neither of us registers a handler twice. The shape is its too: a group of its own,
// `timeout: 10`, and the interpreter's absolute path (see the python check above).
function ensureFamigliaHook(event, matcher, script, args) {
  settings.hooks[event] ??= [];
  const marker = famigliaMarker(script);
  if (settings.hooks[event].some((b) => (b.hooks || []).some((h) => String(h.command || '').replace(/\\/g, '/').includes(marker)))) return false;
  const hook = { type: 'command', command: famigliaCommand(python, HOOKS, script, args), timeout: 10 };
  settings.hooks[event].push(matcher ? { matcher, hooks: [hook] } : { hooks: [hook] });
  return true;
}
// An entry an older version of this installer wrote, under an (event, matcher) the
// manifest no longer lists, would otherwise run forever — nothing else ever removes one.
// Matched by the exact command this installer writes, so a wrapper of yours around the
// same script survives; settings.json is backed up before the write, so this is recoverable.
function pruneStale() {
  const wanted = HOOK_ENTRIES.map(([e, m, s]) => `${e}\0${m || ''}\0${hookCommand(HOOKS, s)}`);
  const removed = [];
  for (const [event, blocks] of Object.entries(settings.hooks)) {
    if (!Array.isArray(blocks)) continue;
    for (const block of blocks) {
      block.hooks = (block.hooks || []).filter((h) => {
        const mine = [...HOOK_FILES, ...OBSOLETE_HOOK_FILES].some((s) => h.command === hookCommand(HOOKS, s));
        if (!mine || wanted.includes(`${event}\0${block.matcher || ''}\0${h.command}`)) return true;
        removed.push(`${event}${block.matcher ? `/${block.matcher}` : ''}`);
        return false;
      });
    }
    settings.hooks[event] = blocks.filter((b) => (b.hooks || []).length > 0);
    if (settings.hooks[event].length === 0) delete settings.hooks[event];
  }
  return removed;
}

// Fills in the settings this loop is tuned against, and only where you have no value of
// your own — a key you already set is yours, even when it disagrees with ours. Returns
// the keys it added so the run says exactly what changed in your settings.json. An object
// you already have is filled key by key (skillOverrides, attribution), so one entry of yours
// never costs you the rest, and never loses to ours.
function fillDefaults(target, defaults, prefix) {
  const filled = [];
  for (const [key, value] of Object.entries(defaults)) {
    if (isObject(value) && isObject(target[key])) { filled.push(...fillDefaults(target[key], value, `${prefix}${key}.`)); continue; }
    if (key in target) continue;
    target[key] = structuredClone(value);
    filled.push(`${prefix}${key}=${isObject(value) ? JSON.stringify(value).slice(0, 40) + '…' : value}`);
  }
  return filled;
}

let added = 0;
for (const [event, matcher, script] of HOOK_ENTRIES) added += ensureHook(event, matcher, script) ? 1 : 0;
for (const [event, matcher, script, args] of FAMIGLIA_HOOKS) added += ensureFamigliaHook(event, matcher, script, args) ? 1 : 0;
const stale = pruneStale();
// an env that is not an object is yours to fix — writing into it would throw, and
// replacing it would destroy whatever you meant by it
settings.env ??= {};
const usableEnv = isObject(settings.env);
if (!usableEnv) warn('settings.json has an "env" that is not an object; left it alone and skipped the recommended env keys.');
const filled = [
  ...(usableEnv ? fillDefaults(settings.env, RECOMMENDED_ENV, 'env.') : []),
  ...fillDefaults(settings, RECOMMENDED_SETTINGS, ''),
];
// Only on the flag, and only ever additive: an allow entry is a mandatory exception that
// overrides matching soft denies, so the list stays as you wrote it. A permissions block of
// another shape is yours: writing into it would throw, or destroy what you meant by it.
const usablePermissions = settings.permissions === undefined
  || (isObject(settings.permissions) && (settings.permissions.allow === undefined || Array.isArray(settings.permissions.allow)));
const allowAdded = [];
if (withReleasePermissions && !usablePermissions) {
  warn('settings.json has a "permissions" block this installer does not recognize; left it alone and skipped the release allow rules.');
} else if (withReleasePermissions) {
  settings.permissions ??= {};
  settings.permissions.allow ??= [];
  for (const rule of RELEASE_PERMISSIONS) {
    if (settings.permissions.allow.includes(rule)) continue;
    settings.permissions.allow.push(rule);
    allowAdded.push(rule);
  }
}
const merged = JSON.stringify(settings, null, 2) + '\n';
// Only on a real change: a run that merges nothing would otherwise replace your
// pre-install settings with a copy of themselves.
if (fs.existsSync(SETTINGS) && fs.readFileSync(SETTINGS, 'utf8') !== merged) backup(SETTINGS);
fs.writeFileSync(SETTINGS, merged);
log(added ? `merged ${added} hook entr${added === 1 ? 'y' : 'ies'} into settings.json` : 'settings.json already had all hook entries (no change)');
if (stale.length) log(`removed ${stale.length} stale hook entr${stale.length === 1 ? 'y' : 'ies'} this installer no longer registers (${stale.join(', ')})`);
if (filled.length) {
  log(`set ${filled.length} recommended setting${filled.length === 1 ? '' : 's'} that had no value of yours: ${filled.join(', ')}`);
  log('these take effect on the next `claude` start; the backup above has your previous settings.json');
} else {
  log('settings.json already had every recommended env key and setting (no change)');
}
log(!withReleasePermissions
  ? 'skipped the release allow rules for git push, gh pr and git tag. Add them with:  node install.mjs --with-release-permissions'
  : allowAdded.length
    ? `added ${allowAdded.length} release allow rule${allowAdded.length === 1 ? '' : 's'} to settings.permissions.allow: ${allowAdded.join(', ')}`
    : 'settings.permissions.allow already had every release allow rule (no change)');
// Not filled by us, so it survives fillDefaults: it applies to every model at once and
// overrides the per-role `effort:` in each agent file.
if (usableEnv && settings.env.CLAUDE_CODE_EFFORT_LEVEL !== undefined) {
  warn('settings.env.CLAUDE_CODE_EFFORT_LEVEL overrides the effort: line in every agent file.');
  warn('Remove it and set the root\'s effort with /effort instead.');
}
// Versions before this one filled it in, and nothing here removes a key you now own.
if (usableEnv && /^(1|true|yes|on)$/i.test(settings.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS || '')) {
  warn('settings.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS makes a named subagent a teammate, which costs the reviewer its fresh context.');
  warn('Remove it and run `node doctor.mjs` for the rest of the reason.');
}

// --- 4. Version stamp for update-check.mjs, and the record of what this run installed ---
// The installed side carries no manifest, so the hook has nothing to compare against
// unless the installer leaves the version and the clone it came from behind. `latest` is
// dropped on every install: it describes a comparison against a version now superseded.
// checkedAt goes back to 0 with it: a cache from before this install describes a
// comparison against the version it just replaced, so the next session should re-check.
fs.writeFileSync(statePath, JSON.stringify({ ...state, version: VERSION, repo: REPO, flags, files: installed, latest: null, checkedAt: 0 }, null, 2) + '\n');
log(`recorded version ${VERSION} in ${statePath} — update-check.mjs compares it against this clone's tags once a day`);

// --- 5. Leftovers from the Codex Sol era (tag v1-sol) ---
const watchdog = path.join(HOOKS, 'advisor-watchdog.sh');
if (fs.existsSync(watchdog)) {
  warn(`${watchdog} is left over from the Codex Sol advisor and nothing references it now.`);
  warn('Nothing here reads it, so it is inert — delete it by hand when you want it gone.');
}

log('Verify the gate\'s payload assumption against this Claude Code build: node doctor.mjs --probe');
log('done. Restart Claude Code (plain `claude`) so the skills, agents, rules and hooks load. See README for how the topology works.');
