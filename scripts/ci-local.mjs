#!/usr/bin/env node
// Local merge gate: the checks from .github/workflows/test.yml and release-guard.yml, run in
// parallel. Change both together so the two lists never drift.
// Usage: npm run ci [-- --no-linux] [--allow-dirty] [--status]   (alias: npm run ci:local)
// --status posts the result as commit status `local-ci` on HEAD (full run, clean tree, HEAD pushed).
// The Linux leg runs the suite in a clean node:22 container. Set CONSIGLIERE_CI_DOCKER_CONTEXT to
// use a remote Docker host (default: Docker's current context); the tree is streamed in as a tar,
// since bind mounts do not work with a remote context. --no-linux turns a missing Docker into a warning.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = 'usage: npm run ci [-- --no-linux] [--allow-dirty] [--status]';
const flags = new Set(process.argv.slice(2));
for (const f of flags) {
  if (!['--no-linux', '--allow-dirty', '--status'].includes(f)) die(USAGE, 2);
}
const noLinux = flags.has('--no-linux');
const allowDirty = flags.has('--allow-dirty');
const postStatus = flags.has('--status');

function die(msg, code = 1) {
  console.error(msg.startsWith('usage') ? msg : `error: ${msg}`);
  process.exit(code);
}

const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
const gitOut = (...args) => {
  const r = git(...args);
  return r.status === 0 ? r.stdout.trim() : null;
};

if (postStatus) {
  if (allowDirty || noLinux) die('--status needs the full check on a clean tree (no --allow-dirty/--no-linux)', 2);
  if (spawnSync('gh', ['--version']).error) die('gh missing. Install: https://cli.github.com');
  const upstream = gitOut('rev-parse', '--verify', '-q', '@{u}');
  if (!upstream) die('--status: branch has no upstream');
  if (upstream !== gitOut('rev-parse', 'HEAD')) die('--status: HEAD is not pushed to its upstream');
}

// CI checks HEAD: modified or untracked files would make a local pass lie.
const dirty = git('status', '--porcelain');
if (dirty.status !== 0) die('not a git repository, or git is missing');
if (dirty.stdout.trim()) {
  if (!allowDirty) {
    console.error(dirty.stdout.trimEnd());
    die('dirty working tree. Commit or stash first, or pass --allow-dirty');
  }
  console.error('warning: --allow-dirty, checking the working tree instead of HEAD');
}
if (noLinux) console.error('warning: --no-linux, the Linux container run is skipped');

const sec = (t0) => ((performance.now() - t0) / 1000).toFixed(1);
const counts = (out) => {
  const n = (k) => Number(new RegExp(`^(?:# |ℹ )${k} (\\d+)`, 'm').exec(out)?.[1] ?? NaN);
  const [pass, fail, skip] = [n('pass'), n('fail'), n('skipped')];
  return Number.isNaN(pass) ? '' : `${pass} pass, ${fail} fail, ${skip} skip`;
};

// Run a command, collecting its output; `input` is a Buffer or a stream piped to stdin.
function run(cmd, args, { input } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd: root, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('error', (e) => resolve({ rc: 1, out: `${cmd}: ${e.message}\n` }));
    p.on('close', (rc) => resolve({ rc: rc ?? 1, out }));
    if (input) {
      p.stdin.on('error', () => {});
      if (Buffer.isBuffer(input)) p.stdin.end(input);
      else input.pipe(p.stdin);
    }
  });
}

const testGlob = () => {
  // Same as the workflow: the shell glob, expanded here so it works without a shell.
  const r = git('ls-files', '-co', '--exclude-standard', '--', 'tests/*.test.mjs');
  return r.stdout.split('\n').filter((f) => f && existsSync(join(root, f)) && !f.slice(6).includes('/'));
};

async function host() {
  const files = testGlob();
  if (!files.length) return { rc: 1, out: 'no tests/*.test.mjs found\n' };
  const r = await run(process.execPath, ['--test', ...files]);
  return { ...r, note: counts(r.out) };
}

async function linux() {
  const ctx = process.env.CONSIGLIERE_CI_DOCKER_CONTEXT;
  const docker = ctx ? ['--context', ctx] : [];
  const where = ctx ? `context "${ctx}"` : 'the current context';
  const probe = await run('docker', [...docker, 'version', '--format', '{{.Server.Version}}']);
  if (probe.rc !== 0) {
    return {
      rc: 1,
      out: `docker unavailable on ${where}. Start Docker or set CONSIGLIERE_CI_DOCKER_CONTEXT, or pass --no-linux.\n${probe.out}`,
    };
  }
  const files = git('ls-files', '-co', '--exclude-standard', '-z')
    .stdout.split('\0')
    .filter((f) => f && existsSync(join(root, f)));
  const tarArgs = ['-cf', '-', '--null', '-T', '-'];
  if (process.platform === 'darwin') tarArgs.unshift('--no-xattrs');
  const tar = spawn('tar', tarArgs, {
    cwd: root,
    env: { ...process.env, COPYFILE_DISABLE: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let tarErr = '';
  tar.stderr.on('data', (d) => (tarErr += d));
  tar.stdin.on('error', () => {});
  tar.stdin.end(files.join('\0') + '\0');
  const script = [
    'set -e',
    'mkdir /w && cd /w && tar x',
    'git init -q',
    'git add -A',
    'git -c user.name=ci -c user.email=ci@localhost commit -q -m ci',
    'node --test tests/*.test.mjs',
  ].join('\n');
  const r = await run('docker', [...docker, 'run', '--rm', '-i', 'node:22', 'sh', '-c', script], { input: tar.stdout });
  return { ...r, out: tarErr + r.out, note: counts(r.out) };
}

function syncCheck() {
  return run(process.execPath, ['scripts/sync-famiglia.mjs', '--check']);
}

async function releaseGuard() {
  const tags = (gitOut('tag', '--points-at', 'HEAD', 'v*') ?? '').split('\n').filter(Boolean);
  if (!tags.length) return { rc: 0, out: '', note: 'no v* tag on HEAD' };
  const { VERSION } = await import('../manifest.mjs');
  const bad = tags.filter((t) => t.replace(/^v/, '') !== VERSION);
  if (bad.length) return { rc: 1, out: `tag ${bad.join(', ')} disagrees with manifest.VERSION ${VERSION}\n` };
  return { rc: 0, out: '', note: `${tags[0]} matches ${VERSION}` };
}

const jobs = [
  ['host', host],
  ...(noLinux ? [] : [['linux', linux]]),
  ['sync-famiglia', syncCheck],
  ['release-guard', releaseGuard],
];

const started = performance.now();
const results = await Promise.all(
  jobs.map(async ([name, fn]) => {
    const t0 = performance.now();
    let r;
    try {
      r = await fn();
    } catch (e) {
      r = { rc: 1, out: `${e.stack ?? e}\n` };
    }
    return { name, ...r, secs: sec(t0) };
  }),
);

console.log(`\n${'task'.padEnd(14)} ${'status'.padEnd(6)} ${'seconds'.padStart(7)}  detail`);
for (const r of results) {
  console.log(`${r.name.padEnd(14)} ${(r.rc === 0 ? 'ok' : 'FAIL').padEnd(6)} ${r.secs.padStart(7)}  ${r.note ?? ''}`);
}
console.log(`wall ${sec(started)}s`);

const failed = results.filter((r) => r.rc !== 0);
if (postStatus) {
  const state = failed.length ? 'failure' : 'success';
  const desc = failed.length ? `local ci failed: ${failed.map((r) => r.name).join(' ')}` : 'local ci passed';
  const sha = gitOut('rev-parse', 'HEAD');
  const gh = spawnSync(
    'gh',
    ['api', `repos/{owner}/{repo}/statuses/${sha}`, '-f', `state=${state}`, '-f', 'context=local-ci', '-f', `description=${desc.slice(0, 140)}`],
    { cwd: root, encoding: 'utf8' },
  );
  if (gh.status !== 0) die(`could not post the local-ci status: ${gh.stderr.trim()}`);
  console.log(`posted local-ci status: ${state}`);
}
if (failed.length) {
  for (const r of failed) console.log(`\n===== ${r.name} (failed) =====\n${r.out.trimEnd() || '(no output)'}`);
  console.log(`\nFAILED: ${failed.map((r) => r.name).join(' ')}`);
  process.exit(1);
}
