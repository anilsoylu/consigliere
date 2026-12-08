// scripts/sync-famiglia.mjs writes into the clone it lives in, so each case runs a copy of
// it inside a throwaway tree, against a throwaway famiglia repo.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const temps = [];
test.after(() => { for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true }); });

const write = (root, file, text) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};
const read = (root, file) => fs.readFileSync(path.join(root, file), 'utf8');
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

function famiglia() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'famiglia-fixture-'));
  temps.push(dir);
  git(dir, 'init', '-q');
  write(dir, 'LICENSE', 'licence\n');
  write(dir, 'LICENSES/x/LICENSE', 'x\n');
  write(dir, 'skills/foo/SKILL.md', 'upstream foo\n');
  write(dir, 'skills/bar/SKILL.md', 'upstream bar\n');
  write(dir, 'skills/review/reviewer.md', 'reviewer\n');
  write(dir, 'skills/kickoff/references/agents/worker.md', 'upstream worker\n');
  write(dir, 'skills/kickoff/hooks/guard.py', 'guard\n');
  write(dir, 'skills/kickoff/hooks/stop-check.py', 'stop\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  return dir;
}

function tree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'consigliere-sync-'));
  temps.push(root);
  for (const f of ['scripts/sync-famiglia.mjs', 'manifest.mjs', 'hooks/config-dir.mjs']) write(root, f, fs.readFileSync(path.join(REPO, f), 'utf8'));
  write(root, 'skills/consig-upgrade/SKILL.md', 'ours\n');
  write(root, 'skills/old-skill/SKILL.md', 'gone upstream\n');
  write(root, 'overlays/skills/foo/SKILL.md', 'overlaid foo\n');
  write(root, 'overlays/skills/kickoff/references/agents/worker.md', 'overlaid worker\n');
  return root;
}

const sync = (root, from, ...args) => spawnSync(process.execPath, [path.join(root, 'scripts', 'sync-famiglia.mjs'), '--from', from, ...args], { encoding: 'utf8' });

test('an overlay replaces the synced file, including the agent copy, and the lock records its base', () => {
  const from = famiglia();
  const root = tree();

  const run = sync(root, from);

  assert.equal(run.status, 0, run.stderr);
  assert.equal(read(root, 'skills/foo/SKILL.md'), 'overlaid foo\n');
  assert.equal(read(root, 'skills/bar/SKILL.md'), 'upstream bar\n', 'a file with no overlay is upstream\'s');
  assert.equal(read(root, 'skills/kickoff/references/agents/worker.md'), 'overlaid worker\n');
  assert.equal(read(root, 'agents/worker.md'), 'overlaid worker\n', 'the agent file comes from the overlay too');
  assert.equal(read(root, 'agents/reviewer.md'), 'reviewer\n');
  assert.equal(read(root, 'hooks/famiglia/guard.py'), 'guard\n');
  assert.equal(read(root, 'LICENSES/famiglia/LICENSE'), 'licence\n');
  assert.equal(read(root, 'skills/consig-upgrade/SKILL.md'), 'ours\n', 'consigliere\'s own skill is kept');
  assert.equal(fs.existsSync(path.join(root, 'skills/old-skill')), false, 'a skill famiglia does not have is removed');
  const lock = JSON.parse(read(root, 'famiglia.lock.json'));
  assert.equal(lock.ref, git(from, 'rev-parse', 'HEAD'));
  assert.equal(lock.overlays['skills/foo/SKILL.md'], git(from, 'rev-parse', 'HEAD:skills/foo/SKILL.md'));
  assert.equal(sync(root, from, '--check').status, 0);
});

test('--check reports an overlay whose upstream file changed, and one whose target is gone', () => {
  const from = famiglia();
  const root = tree();
  assert.equal(sync(root, from).status, 0);

  write(from, 'skills/foo/SKILL.md', 'upstream foo, rewritten\n');
  git(from, 'rm', '-q', 'skills/kickoff/references/agents/worker.md');
  git(from, 'commit', '-qam', 'move on');
  const head = git(from, 'rev-parse', 'HEAD');

  const check = sync(root, from, '--ref', head, '--check');

  assert.equal(check.status, 1);
  assert.match(check.stderr, /stale +overlays\/skills\/foo\/SKILL\.md/);
  assert.match(check.stderr, /orphan +overlays\/skills\/kickoff\/references\/agents\/worker\.md/);
  assert.equal(read(root, 'skills/foo/SKILL.md'), 'overlaid foo\n', '--check writes nothing');
});

test('a ref starting with "-" is refused, from --ref and from the lock, before git runs', () => {
  const from = famiglia();
  const root = tree();
  const witness = path.join(root, 'ran');
  const evil = `--upload-pack=touch ${witness}`;

  const viaFlag = sync(root, from, '--ref', evil);
  assert.equal(viaFlag.status, 1, viaFlag.stderr);
  assert.match(viaFlag.stderr, /starts with "-"/);

  write(root, 'famiglia.lock.json', JSON.stringify({ ref: evil }));
  const viaLock = sync(root, from);
  assert.equal(viaLock.status, 1, viaLock.stderr);
  assert.match(viaLock.stderr, /starts with "-"/);
  assert.equal(fs.existsSync(witness), false);
  assert.equal(read(root, 'skills/old-skill/SKILL.md'), 'gone upstream\n', 'nothing was synced');
});

// git add refuses these names, but a hostile repo can still carry them: build the trees by hand.
function evilFamiglia(name) {
  const dir = famiglia();
  const run = (input, ...args) => execFileSync('git', args, { cwd: dir, input, encoding: 'utf8' }).trim();
  const blob = run('evil\n', 'hash-object', '-w', '--stdin');
  const tree = (name, mode, oid) => run(`${mode} ${mode === '040000' ? 'tree' : 'blob'} ${oid}\t${name}\0`, 'mktree', '-z');
  const parts = name.split('/');
  let oid = blob;
  parts.reverse().forEach((part, i) => { oid = tree(part, i === 0 ? '100644' : '040000', oid); });
  return { from: dir, commit: git(dir, 'commit-tree', oid, '-m', 'evil') };
}

test('a file name that escapes the repo or holds a newline is refused and nothing is written', () => {
  for (const name of ['skills/../../escaped.txt', 'skills/new\nline.md']) {
    const { from, commit } = evilFamiglia(name);
    const root = tree();

    const run = sync(root, from, '--ref', commit);

    assert.equal(run.status, 1, `${JSON.stringify(name)}: ${run.stderr}`);
    assert.match(run.stderr, /unsafe name/);
    assert.equal(fs.existsSync(path.join(root, 'famiglia.lock.json')), false);
    assert.equal(fs.existsSync(path.join(root, '..', 'escaped.txt')), false);
    assert.equal(read(root, 'skills/old-skill/SKILL.md'), 'gone upstream\n');
  }
});
