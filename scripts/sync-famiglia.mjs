#!/usr/bin/env node
// Copies famiglia's skills, agents, licenses and Claude Code hooks into this repo, so it
// stays the single source of what install.mjs ships. Only files git tracks at the chosen ref
// are copied, so a stray __pycache__ in the clone never comes along.
//
// Files under overlays/ (same relative paths as in famiglia) replace the synced file, so a
// change consigliere carries never touches famiglia. The lock records the famiglia blob each
// overlay was written against; when upstream's file moves on, the overlay needs a refresh,
// and the run says so. To accept an overlay as refreshed, delete its entry from the lock.
//
//   node scripts/sync-famiglia.mjs [--from <famiglia clone>] [--ref <git ref>] [--check]
//
// --from  default ../famiglia when that is a clone of famiglia-agent-skills, else a shallow
//         clone in the temp dir
// --ref   default: the ref in famiglia.lock.json, else origin/master, else HEAD
// --check lists the drift and exits 1 without writing anything
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { walk } from '../manifest.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAMIGLIA_URL = 'https://github.com/anilsoylu/famiglia-agent-skills';
const LOCK = path.join(REPO, 'famiglia.lock.json');
// consigliere's own skill: not in famiglia, so the sync neither replaces nor deletes it
const KEPT = ['skills/consig-upgrade/'];
// Directories the sync owns outright: whatever sits in them and is not in famiglia is removed.
const OWNED = ['skills', 'LICENSES', 'agents', 'hooks/famiglia'];

const fail = (message) => { console.error(`sync-famiglia: ${message}`); process.exit(2); };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 }).trim();

const argv = process.argv.slice(2);
const value = (flag) => {
  const i = argv.indexOf(flag);
  if (i === -1) return null;
  return argv[i + 1] ?? fail(`${flag} needs a value`);
};
const check = argv.includes('--check');
for (const a of argv.filter((a, i) => a.startsWith('--') && !['--from', '--ref'].includes(argv[i - 1]) && !['--from', '--ref', '--check'].includes(a))) fail(`unknown option ${a}`);

const isFamiglia = (dir) => {
  try { return git(dir, 'remote', 'get-url', 'origin').includes('famiglia-agent-skills'); } catch { return false; }
};
let lock = {};
try { lock = JSON.parse(fs.readFileSync(LOCK, 'utf8')); } catch {}
const wanted = value('--ref') || lock.ref || null;
// A leading dash would be parsed by git as an option (--upload-pack=... runs a command).
if (typeof wanted === 'string' && wanted.startsWith('-')) { console.error(`sync-famiglia: refusing ref ${wanted}: it starts with "-"`); process.exit(1); }

let from = value('--from');
if (!from) {
  const sibling = path.join(REPO, '..', 'famiglia');
  if (isFamiglia(sibling)) from = sibling;
  else {
    from = fs.mkdtempSync(path.join(os.tmpdir(), 'famiglia-'));
    git(REPO, 'clone', '--depth', '1', FAMIGLIA_URL, from);
    process.on('exit', () => fs.rmSync(from, { recursive: true, force: true }));
  }
}
const resolve = (ref) => { try { return git(from, 'rev-parse', '--verify', `${ref}^{commit}`); } catch { return null; } };
let ref = wanted && (resolve(wanted) || (spawnSync('git', ['fetch', '--depth', '1', 'origin', '--', wanted], { cwd: from }).status === 0 && resolve(wanted)));
if (wanted && !ref) fail(`${wanted} is not a commit in ${from}`);
ref ||= resolve('origin/master') || resolve('HEAD');
if (!ref) fail(`${from} has no commits`);

// every tracked regular file at the ref, content read through one git process
const entries = git(from, 'ls-tree', '-r', '-z', ref).split('\0').filter(Boolean).map((line) => {
  const [meta, file] = line.split('\t');
  const [mode, type, oid] = meta.split(' ');
  return { mode, type, oid, file };
}).filter((e) => e.type === 'blob' && e.mode !== '120000');
// Names come from git and become write/remove paths: nothing may leave this repo, and a newline
// would corrupt the cat-file input. Checked before anything is written.
for (const { file } of entries) {
  if (file.includes('\n') || !path.resolve(REPO, file).startsWith(REPO + path.sep)) { console.error(`sync-famiglia: refusing unsafe name ${JSON.stringify(file)} in famiglia at ${ref}`); process.exit(1); }
}
const cat = spawnSync('git', ['cat-file', '--batch'], { cwd: from, input: entries.map((e) => `${ref}:${e.file}\n`).join(''), maxBuffer: 1 << 30 });
if (cat.status !== 0) fail(`git cat-file failed: ${cat.stderr}`);
const contents = new Map();
let offset = 0;
for (const e of entries) {
  const eol = cat.stdout.indexOf(10, offset);
  const size = Number(cat.stdout.subarray(offset, eol).toString().split(' ')[2]);
  contents.set(e.file, { data: cat.stdout.subarray(eol + 1, eol + 1 + size), exec: e.mode === '100755', oid: e.oid });
  offset = eol + 1 + size + 1;
}

// Overlays replace the famiglia file they are named after; the sha is the upstream blob the
// overlay was based on. One with no upstream file left has nothing to replace.
const OVERLAYS = path.join(REPO, 'overlays');
const overlayBase = {};
const problems = [];
for (const file of walk(OVERLAYS)) {
  const upstream = contents.get(file);
  if (!upstream) { problems.push(`orphan    overlays/${file} (no such file in famiglia at ${ref})`); continue; }
  const recorded = lock.overlays?.[file];
  overlayBase[file] = recorded ?? upstream.oid;
  if (recorded && recorded !== upstream.oid) problems.push(`stale     overlays/${file} (written against ${recorded.slice(0, 9)}, famiglia now has ${upstream.oid.slice(0, 9)}; refresh it)`);
  contents.set(file, { data: fs.readFileSync(path.join(OVERLAYS, file)), exec: upstream.exec, oid: upstream.oid });
}

// destination (relative to this repo) -> { data, exec }
const wantedFiles = new Map();
const put = (dest, source) => wantedFiles.set(dest, contents.get(source));
for (const file of contents.keys()) {
  if (file.startsWith('skills/') || file.startsWith('LICENSES/')) put(file, file);
  const agent = /^skills\/kickoff\/references\/agents\/([^/]+\.md)$/.exec(file);
  if (agent) put(`agents/${agent[1]}`, file);
}
put('LICENSES/famiglia/LICENSE', 'LICENSE');
put('agents/reviewer.md', 'skills/review/reviewer.md');
for (const hook of ['guard.py', 'stop-check.py']) put(`hooks/famiglia/${hook}`, `skills/kickoff/hooks/${hook}`);
for (const [dest, entry] of wantedFiles) if (!entry) fail(`famiglia at ${ref} has no source for ${dest}`);
for (const dest of [...wantedFiles.keys()].filter((d) => KEPT.some((k) => d.startsWith(k)))) wantedFiles.delete(dest);

const drift = [];
for (const [dest, { data }] of wantedFiles) {
  const file = path.join(REPO, dest);
  if (!fs.existsSync(file)) drift.push(`missing   ${dest}`);
  else if (!fs.readFileSync(file).equals(data)) drift.push(`changed   ${dest}`);
}
const extra = OWNED.flatMap((dir) => walk(path.join(REPO, dir)).map((f) => `${dir}/${f}`))
  .filter((f) => !wantedFiles.has(f) && !KEPT.some((k) => f.startsWith(k)));
drift.push(...extra.map((f) => `extra     ${f}`));
const lockText = JSON.stringify({ repo: FAMIGLIA_URL, ref, overlays: overlayBase }, null, 2) + '\n';
if (!fs.existsSync(LOCK) || fs.readFileSync(LOCK, 'utf8') !== lockText) drift.push(`changed   famiglia.lock.json (${ref})`);

drift.push(...problems);
if (check) {
  if (drift.length) { console.error(`famiglia drift at ${ref}:\n${drift.join('\n')}`); process.exit(1); }
  console.log(`in sync with famiglia ${ref}`);
  process.exit(0);
}

for (const f of extra) fs.rmSync(path.join(REPO, f));
for (const [dest, { data, exec }] of wantedFiles) {
  const file = path.join(REPO, dest);
  if (fs.existsSync(file) && fs.readFileSync(file).equals(data)) continue;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data, { mode: exec ? 0o755 : 0o644 });
  if (exec) fs.chmodSync(file, 0o755);
}
// directories the removals left empty, leaves first
const pruneEmpty = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) pruneEmpty(path.join(dir, e.name));
  if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
};
for (const dir of OWNED) if (fs.existsSync(path.join(REPO, dir))) pruneEmpty(path.join(REPO, dir));
fs.writeFileSync(LOCK, lockText);
if (problems.length) console.error(problems.join('\n'));
console.log(`synced famiglia ${ref}: ${drift.length} change${drift.length === 1 ? '' : 's'}`);
