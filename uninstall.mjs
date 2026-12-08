#!/usr/bin/env node
// Consigliere uninstaller — removes the skills, agents, hooks and rules it placed, and strips
// ONLY the consigliere hook entries from settings.json, leaving your other hooks untouched.
// Backs up settings.json before editing. Your .consigliere.bak files and the
// .consigliere-backup directory are left in place.
// A file is only deleted when it is still byte-identical to what the installer placed, so
// anything you wrote or edited yourself is never silently removed.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STATE_FILE, HOOK_FILES, OBSOLETE_HOOK_FILES, OBSOLETE_AGENT_FILES, OBSOLETE_RULE_FILES, AGENT_FILES, DEFAULT_RULES, FAMIGLIA_HOOK_FILES, famigliaMarker, claudeDir, skillFiles } from './manifest.mjs';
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
const blobHash = (buf) => crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');

let state = {};
try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch {}

// --- 1. Remove the files this installer placed, untouched ones only ---
// What counts as untouched: the bytes the state file recorded at install time (a 2.x install
// has none, so its release's list stands in), or this clone's current copy.
const known = new Map();
const know = (rel, hash) => known.set(rel, [...(known.get(rel) || []), hash]);
const shipped = (files, dir, base) => {
  for (const f of files) know(path.posix.join(base, f), blobHash(fs.readFileSync(path.join(REPO, dir, f))));
};
for (const [skill, files] of Object.entries(skillFiles(REPO))) shipped(files, path.join('skills', skill), `skills/${skill}`);
shipped(AGENT_FILES, 'agents', 'agents');
shipped(HOOK_FILES, 'hooks', 'hooks');
shipped(FAMIGLIA_HOOK_FILES, path.join('hooks', 'famiglia'), 'hooks/famiglia');
shipped(DEFAULT_RULES, 'rules', 'rules');
const recorded = state.files && typeof state.files === 'object' && !Array.isArray(state.files) ? state.files : LEGACY_2X_FILES;
for (const [rel, hash] of Object.entries(recorded)) know(rel, hash);

// A file you edited is yours. For a hook, its settings.json entry still goes in step 2,
// so the file is left in place but no longer wired up. Directories this empties go too, up
// to but never including skills/, agents/, hooks/ or rules/: those are the harness's own.
const BASE_DIRS = [SKILLS, AGENTS, HOOKS, RULES, CLAUDE];
for (const [rel, hashes] of known) {
  const file = path.join(CLAUDE, rel);
  // a hand-edited state file must not be a way to delete outside the config dir
  if (!path.resolve(file).startsWith(CLAUDE + path.sep) || !fs.existsSync(file)) continue;
  if (!hashes.includes(blobHash(fs.readFileSync(file)))) { log(`kept ${rel} — it differs from what was installed, so it is yours to delete`); continue; }
  fs.rmSync(file);
  log(`removed ${rel}`);
  for (let dir = path.dirname(file); !BASE_DIRS.includes(dir); dir = path.dirname(dir)) {
    try { fs.rmdirSync(dir); } catch { break; }
  }
}

// Left by a version before this one. There is no repo copy left to compare against, so
// the keep-what-you-edited rule cannot apply — an upgrade would have deleted it anyway.
for (const [dir, obsolete] of [[HOOKS, OBSOLETE_HOOK_FILES], [AGENTS, OBSOLETE_AGENT_FILES], [RULES, OBSOLETE_RULE_FILES]]) {
  for (const f of obsolete) {
    const stale = path.join(dir, f);
    if (fs.existsSync(stale)) { fs.rmSync(stale); log(`removed ${path.basename(dir)}/${f} — shipped by an earlier version`); }
  }
}

// Machine state, not a file anyone edits, so the byte-identical rule does not apply.
// Left behind it would claim a version is installed when nothing is.
if (fs.existsSync(statePath)) { fs.rmSync(statePath, { force: true }); log(`removed ${statePath}`); }

// --- 2. Strip consigliere hook entries from settings.json (keep the rest) ---
if (fs.existsSync(SETTINGS)) {
  const bak = `${SETTINGS}.consigliere-uninstall.bak`;
  if (!fs.existsSync(bak)) fs.copyFileSync(SETTINGS, bak);
  let s;
  try { s = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); }
  catch { log('settings.json is not valid JSON; left it alone.'); process.exit(0); }
  // famiglia's handlers carry the interpreter's path in front, so they are matched on the
  // directory fragment their own install-hooks.py keys on
  const isOurs = (cmd) => [...HOOK_FILES, ...OBSOLETE_HOOK_FILES].some((a) => (cmd || '').includes(a))
    || FAMIGLIA_HOOK_FILES.some((a) => String(cmd || '').replace(/\\/g, '/').includes(famigliaMarker(a)));
  for (const event of Object.keys(s.hooks || {})) {
    s.hooks[event] = (s.hooks[event] || [])
      .map((block) => ({ ...block, hooks: (block.hooks || []).filter((h) => !isOurs(h.command)) }))
      .filter((block) => (block.hooks || []).length > 0);
    if (s.hooks[event].length === 0) delete s.hooks[event];
  }
  fs.writeFileSync(SETTINGS, JSON.stringify(s, null, 2) + '\n');
  log('stripped consigliere hook entries from settings.json (your other hooks kept)');
  // The recommended env keys and the model setting are not reverted. Once written they
  // read as your settings, not this package's — an installer that fills a gap has no way
  // to tell later whether you kept the value on purpose. permissions.allow stays for that
  // reason too, and because dropping an entry takes a capability away without saying so.
  log('left your env keys and other settings alone; the backup above predates this run');
}

log('done. Restart Claude Code so the skills, agents, rules and hooks stop loading.');
