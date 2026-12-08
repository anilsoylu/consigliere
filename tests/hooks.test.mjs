import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const GATE = path.join(ROOT, 'hooks', 'orchestrator-gate.mjs');
const FLOW = path.join(ROOT, 'hooks', 'flow-gate.mjs');
const LANG = path.join(ROOT, 'hooks', 'commit-language.mjs');
const RATIO = path.join(ROOT, 'hooks', 'comment-ratio.mjs');
const PROBE = path.join(ROOT, 'hooks', 'payload-probe.mjs');
const UPDATE = path.join(ROOT, 'hooks', 'update-check.mjs');

const scratch = [];
const homes = scratch; // the unchanged hook tests below push their fixtures here
const tmp = (prefix, parent = os.tmpdir()) => {
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  scratch.push(dir);
  return dir;
};
// Markers and budgets live in the hooks' temp dir, so every hook runs against this one and the
// whole directory goes away at the end. Session ids stay unique per test.
const HOOK_TMP = tmp('consigliere-hooktmp-');
let sidCount = 0;
const session = (name) => `consigliere-test-${name}-${sidCount++}`;

test.after(() => { for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true }); });

// Rules and skills the hooks self-gate on. `skills` lists the ones installed in the fixture.
function cfgFixture({ discipline = true, orchestrator = true, skills = ['clean', 'commit-gate', 'review', 'kickoff'] } = {}) {
  const dir = tmp('consigliere-cfg-');
  fs.mkdirSync(path.join(dir, 'rules'), { recursive: true });
  if (orchestrator) fs.writeFileSync(path.join(dir, 'rules', 'orchestrator.md'), '');
  if (discipline) fs.writeFileSync(path.join(dir, 'rules', 'coding-discipline.md'), '');
  for (const name of skills) {
    fs.mkdirSync(path.join(dir, 'skills', name), { recursive: true });
    fs.writeFileSync(path.join(dir, 'skills', name, 'SKILL.md'), '');
  }
  return dir;
}

// The edit gate exempts temp paths, so these repos must sit outside /tmp: the OS temp dir where
// that is not /tmp (macOS), the checkout elsewhere (removed again by test.after).
const REPO_BASE = /^(\/private)?\/tmp\//.test(fs.realpathSync(os.tmpdir()) + '/') ? ROOT : os.tmpdir();
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
function repo(branch = 'feat/x') {
  const dir = fs.realpathSync(tmp('consigliere-test-repo-', REPO_BASE));
  git(dir, 'init', '-q', '-b', branch);
  return dir;
}
const write = (dir, rel, content = 'x\n') => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
};
const commitAll = (dir, message = 'chore: seed') => { git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', message); };

function envHook(script, payload, cfg, home = null, tmpDir = HOOK_TMP) {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: cfg, TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir };
  // os.homedir() reads HOME on POSIX and USERPROFILE on Windows.
  if (home) Object.assign(env, { HOME: home, USERPROFILE: home });
  return execFileSync(process.execPath, [script], { input: typeof payload === 'string' ? payload : JSON.stringify(payload), encoding: 'utf8', env });
}

const decision = (out) => (out === '' ? 'allow' : JSON.parse(out).hookSpecificOutput.permissionDecision);
const denyReason = (out) => JSON.parse(out).hookSpecificOutput.permissionDecisionReason;
const context = (out) => (out === '' ? '' : JSON.parse(out).hookSpecificOutput.additionalContext);

// ---- orchestrator-gate: the root's edit budget -------------------------------------------

const lines = (n) => Array.from({ length: n }, (_, i) => `const v${i} = ${i};`).join('\n');
const edit = (sid, file, input) => ({ tool_name: 'Edit', session_id: sid, tool_input: { file_path: file, old_string: 'a', new_string: 'b', ...input } });
const write_ = (sid, file, content) => ({ tool_name: 'Write', session_id: sid, tool_input: { file_path: file, content } });
const rootBash = (command) => ({ tool_name: 'Bash', tool_input: { command } });

test('edit gate stands down without its rule, inside a subagent, and on payloads it cannot read', () => {
  const sid = session('stand-down');
  const big = write_(sid, '/repo/src/a.ts', lines(200));
  assert.equal(envHook(GATE, big, cfgFixture({ orchestrator: false })), '');
  assert.equal(envHook(GATE, { ...big, agent_id: 'sub-1' }, cfgFixture()), '');
  assert.equal(envHook(GATE, 'not json', cfgFixture()), '');
});

// The field is Claude Code's, so a shape change is a real failure mode: anything but a
// non-empty string has to read as the root rather than waving the call through.
test('edit gate reads agent_id as a non-empty string, not as truthiness', () => {
  const cfg = cfgFixture();
  for (const agentId of [123, '', true]) {
    const out = envHook(GATE, { ...write_(session('agent-id'), '/repo/src/a.ts', lines(41)), agent_id: agentId }, cfg);
    assert.equal(decision(out), 'deny', String(agentId));
  }
});

test('edit gate allows exactly 40 changed lines and denies 41', () => {
  const cfg = cfgFixture();
  const sid = session('lines');
  assert.equal(envHook(GATE, write_(sid, '/repo/src/a.ts', lines(40)), cfg), '');
  assert.equal(decision(envHook(GATE, write_(sid, '/repo/src/a.ts', lines(41)), cfg)), 'deny');
  // Edit counts the larger side; MultiEdit adds its edits up.
  assert.equal(envHook(GATE, edit(sid, '/repo/src/a.ts', { old_string: lines(40), new_string: 'x' }), cfg), '');
  assert.equal(decision(envHook(GATE, edit(sid, '/repo/src/a.ts', { old_string: lines(41), new_string: 'x' }), cfg)), 'deny');
  assert.equal(decision(envHook(GATE, edit(sid, '/repo/src/a.ts', { old_string: 'x', new_string: lines(41) }), cfg)), 'deny');
  const multi = (a, b) => ({ tool_name: 'MultiEdit', session_id: sid, tool_input: { file_path: '/repo/src/a.ts', edits: [{ old_string: 'a', new_string: lines(a) }, { old_string: 'b', new_string: lines(b) }] } });
  assert.equal(envHook(GATE, multi(20, 20), cfg), '');
  assert.equal(decision(envHook(GATE, multi(20, 21), cfg)), 'deny');
});

test('edit gate denies the third distinct code file and lets a file already edited through', () => {
  const cfg = cfgFixture();
  const sid = session('files');
  const small = (file) => write_(sid, file, 'x = 1\n');
  assert.equal(envHook(GATE, small('/repo/src/a.ts'), cfg), '');
  assert.equal(envHook(GATE, small('/repo/src/b.ts'), cfg), '');
  assert.equal(envHook(GATE, small('/repo/src/a.ts'), cfg), '', 'the same file again is not a new file');
  assert.equal(decision(envHook(GATE, small('/repo/src/c.ts'), cfg)), 'deny');
  assert.equal(envHook(GATE, write_(session('files-other'), '/repo/src/c.ts', 'x'), cfg), '', 'budgets are per session');
});

test('edit gate resets its file budget once the repo HEAD moves', () => {
  const cfg = cfgFixture();
  const sid = session('reset');
  const dir = repo();
  write(dir, 'seed.txt');
  commitAll(dir);
  const small = (name) => write_(sid, path.join(dir, name), 'x = 1\n');
  assert.equal(envHook(GATE, small('a.ts'), cfg), '');
  assert.equal(envHook(GATE, small('b.ts'), cfg), '');
  assert.equal(decision(envHook(GATE, small('c.ts'), cfg)), 'deny');
  write(dir, 'next.txt');
  commitAll(dir, 'feat: next');
  assert.equal(envHook(GATE, small('c.ts'), cfg), '');
  assert.equal(envHook(GATE, small('d.ts'), cfg), '');
});

test('edit gate leaves prose, plans, temp space and Claude config uncounted', () => {
  const cfg = cfgFixture();
  const sid = session('exempt');
  const exempt = ['/repo/README.md', '/repo/docs/a.mdx', '/repo/notes.txt', '/repo/plans/001-x.ts', '/tmp/scratch.mjs',
    path.join(HOOK_TMP, 'x.ts'), path.join(cfg, 'hooks', 'x.mjs'), '/repo/.claude/settings.json', '/repo/photo.png'];
  for (const file of exempt) assert.equal(envHook(GATE, write_(sid, file, lines(200)), cfg), '', file);
  // Nothing above counted toward the file budget either.
  assert.equal(envHook(GATE, write_(sid, '/repo/src/a.ts', 'x'), cfg), '');
  assert.equal(envHook(GATE, write_(sid, '/repo/src/b.ts', 'x'), cfg), '');
  // The trailing separator is why /tmpfoo is not /tmp, nor a sibling of the hook temp dir.
  // The hook always exempts /tmp too, so on Linux this pair needs a hook temp dir outside it.
  const hookTmp = tmp('consigliere-hooktmp-', REPO_BASE);
  assert.equal(decision(envHook(GATE, write_(session('sibling'), `${hookTmp}-x/a.ts`, lines(41)), cfg, null, hookTmp)), 'deny');
  assert.equal(decision(envHook(GATE, write_(session('tmpfoo'), '/tmpfoo/x.ts', lines(41)), cfg)), 'deny');
});

test('edit gate budgets web files as well as source', () => {
  const cfg = cfgFixture();
  for (const ext of ['css', 'scss', 'sass', 'less', 'html', 'vue', 'svelte', 'astro', 'json']) {
    assert.equal(decision(envHook(GATE, write_(session('web'), `/repo/src/a.${ext}`, lines(41)), cfg)), 'deny', ext);
  }
});

test('edit gate ignores everything but Edit, MultiEdit and Write', () => {
  assert.equal(envHook(GATE, rootBash('rm -rf /'), cfgFixture()), '');
});

test('the edit deny briefs a worker and never hands the user a command', () => {
  const reason = denyReason(envHook(GATE, write_(session('reason'), '/repo/src/a.ts', lines(41)), cfgFixture()));
  assert.match(reason, /worker/);
  assert.match(reason, /git diff/);
  assert.match(reason, /do not ask the user/);
  assert.match(reason, /no Bash, heredoc or sed/);
});

// A symlink under a temp root used to carry a write straight out of it.
test('edit gate denies a write a symlink routes out of a temp root', { skip: process.platform === 'win32' && 'symlinks need elevation on Windows' }, () => {
  const dir = tmp('consigliere-link-', HOOK_TMP);
  const link = path.join(dir, 'escape');
  fs.symlinkSync(path.join(ROOT, 'hooks'), link);
  const out = envHook(GATE, write_(session('symlink'), path.join(link, 'a.mjs'), lines(41)), cfgFixture());
  assert.equal(decision(out), 'deny');
});


// ---- flow-gate: the delivery checkpoints --------------------------------------------------

const pre = (sid, cwd, command) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: sid, cwd, tool_input: { command } });
const post = (sid, cwd, command, exit_code = 0) => ({ hook_event_name: 'PostToolUse', tool_name: 'Bash', session_id: sid, cwd, tool_input: { command }, tool_response: { exit_code } });
const invoked = (sid, cwd, skill) => ({ hook_event_name: 'PreToolUse', tool_name: 'Skill', session_id: sid, cwd, tool_input: { skill } });
const typed = (sid, cwd, text) => ({ hook_event_name: 'UserPromptSubmit', session_id: sid, cwd, prompt: text });
const flow = (payload, cfg, tmpDir) => envHook(FLOW, payload, cfg, null, tmpDir);

// A repo with one commit and a staged code file, the shape of "about to commit".
function stagedRepo(file = 'src/a.js', branch = 'feat/x') {
  const dir = repo(branch);
  write(dir, 'seed.txt');
  commitAll(dir);
  write(dir, file);
  git(dir, 'add', file);
  return dir;
}
const COMMIT = 'git commit -m "feat: add a"';

test('a commit with code is denied until commit-gate has run, and the deny names the skill', () => {
  const cfg = cfgFixture();
  const dir = stagedRepo();
  const sid = session('commit');
  const out = flow(pre(sid, dir, COMMIT), cfg);
  assert.equal(decision(out), 'deny');
  assert.match(denyReason(out), /commit-gate skill/);
  assert.doesNotMatch(denyReason(out), /\bnode |\bnpm |`git /);
  assert.match(denyReason(out), /do not work around it/);
  assert.equal(flow(invoked(sid, dir, 'commit-gate'), cfg), '');
  assert.equal(flow(pre(sid, dir, COMMIT), cfg), '');
});

test('commit-gate opens the gate under a plugin prefix and when typed, and nothing else does', () => {
  const cfg = cfgFixture();
  const dir = stagedRepo();
  assert.equal(decision(flow(pre(session('c1'), dir, COMMIT), cfg)), 'deny');
  flow(invoked(session('c2'), dir, 'optimize'), cfg);
  flow(typed(session('c2'), dir, '/commit-gate-ish'), cfg);
  assert.equal(decision(flow(pre(session('c2'), dir, COMMIT), cfg)), 'deny', 'other skills and look-alikes do not open it');
  flow(invoked(session('c3'), dir, 'famiglia:commit-gate'), cfg);
  assert.equal(flow(pre(session('c3'), dir, COMMIT), cfg), '');
  const dir2 = stagedRepo();
  flow(typed(session('c4'), dir2, '<command-name>/commit-gate</command-name>'), cfg);
  assert.equal(flow(pre(session('c4'), dir2, COMMIT), cfg), '');
});

// A shared /tmp lets another user pre-create a predictable marker or state file, so the hooks keep
// theirs in a per-user 0700 directory, and stand down (fail open) when that directory is not theirs.
const userDir = (tmpDir) => path.join(tmpDir, `consigliere-${process.platform === 'win32' ? os.userInfo().username : os.userInfo().uid}`);

test('hook state lives in a per-user directory with mode 0700', { skip: process.platform === 'win32' }, () => {
  const cfg = cfgFixture();
  const tmpDir = tmp('consigliere-userdir-');
  const dir = stagedRepo();
  flow(invoked(session('userdir'), dir, 'commit-gate'), cfg, tmpDir);
  envHook(GATE, write_(session('userdir-edit'), '/repo/src/a.ts', lines(5)), cfg, null, tmpDir);

  const state = userDir(tmpDir);
  assert.equal(fs.statSync(state).mode & 0o777, 0o700);
  assert.equal(fs.readdirSync(state).filter((n) => n.startsWith('consigliere-flow-')).length, 1);
  assert.equal(fs.readdirSync(state).filter((n) => n.startsWith('consigliere-edits-')).length, 1);
  assert.deepEqual(fs.readdirSync(tmpDir).filter((n) => !n.startsWith('consigliere-')), []);
  assert.deepEqual(fs.readdirSync(tmpDir).filter((n) => /^consigliere-(flow|edits)-/.test(n)), [], 'no marker beside the directory');
});

test('a state directory others can write to is not trusted: the gates stand down', { skip: process.platform === 'win32' }, () => {
  const cfg = cfgFixture();
  const tmpDir = tmp('consigliere-userdir-');
  fs.mkdirSync(userDir(tmpDir), { mode: 0o777 });
  fs.chmodSync(userDir(tmpDir), 0o777);
  const dir = stagedRepo();

  // The commit gate keeps no marker it can trust, so it neither denies nor writes one.
  assert.equal(flow(pre(session('untrusted'), dir, COMMIT), cfg, tmpDir), '');
  flow(invoked(session('untrusted'), dir, 'commit-gate'), cfg, tmpDir);
  const sid = session('untrusted-edit');
  for (let i = 0; i < 4; i++) assert.equal(envHook(GATE, write_(sid, `/repo/src/f${i}.ts`, lines(5)), cfg, null, tmpDir), '', 'no budget state to count against');
  assert.deepEqual(fs.readdirSync(userDir(tmpDir)), []);
});

test('a commit of Markdown only passes, and so does one with nothing staged', () => {
  const cfg = cfgFixture();
  const dir = stagedRepo('docs/guide.md');
  assert.equal(flow(pre(session('md'), dir, COMMIT), cfg), '');
  const clean = repo();
  write(clean, 'seed.txt');
  commitAll(clean);
  assert.equal(flow(pre(session('none'), clean, 'git commit --amend --no-edit'), cfg), '');
});

test('a commit of files that are not code passes the gate, whatever the extension', () => {
  const cfg = cfgFixture();
  for (const file of ['notes.txt', 'logo.png']) {
    assert.equal(flow(pre(session(`plain-${file}`), stagedRepo(file), COMMIT), cfg), '', file);
  }
});

test('commit -a counts tracked changes, and an add in the same command counts what it stages', () => {
  const cfg = cfgFixture();
  const dir = repo();
  write(dir, 'src/a.js', 'one\n');
  commitAll(dir);
  write(dir, 'src/a.js', 'two\n');
  assert.equal(decision(flow(pre(session('all'), dir, 'git commit -am "fix: a"'), cfg)), 'deny');
  assert.equal(flow(pre(session('not-all'), dir, 'git commit -m "fix: a"'), cfg), '', 'nothing staged without -a');
  write(dir, 'src/new.js');
  assert.equal(decision(flow(pre(session('add'), dir, 'git add -A && git commit -m "feat: b"'), cfg)), 'deny');
});

test('the commit marker is spent by a successful commit only', () => {
  const cfg = cfgFixture();
  const dir = stagedRepo();
  const sid = session('spent');
  flow(invoked(sid, dir, 'commit-gate'), cfg);
  flow(post(sid, dir, COMMIT, 1), cfg);
  assert.equal(flow(pre(sid, dir, COMMIT), cfg), '', 'a failed commit keeps the marker');
  flow(post(sid, dir, COMMIT, 0), cfg);
  assert.equal(decision(flow(pre(sid, dir, COMMIT), cfg)), 'deny', 'the next commit needs its own gate');
});

test('a commit passes where the gate cannot apply: skill missing, no git, unreadable payload', () => {
  const dir = stagedRepo();
  assert.equal(flow(pre(session('no-skill'), dir, COMMIT), cfgFixture({ skills: ['clean'] })), '');
  assert.equal(flow(pre(session('no-git'), os.tmpdir(), COMMIT), cfgFixture()), '');
  assert.equal(flow('not json', cfgFixture()), '');
  assert.equal(flow(pre(session('prose'), dir, 'gh pr create --body "we run git commit later"'), cfgFixture({ skills: ['commit-gate'] })), '');
});

test('gh pr create needs a handoff skill on this branch, and spends it when the PR opens', () => {
  const cfg = cfgFixture();
  const dir = repo('feat/a');
  write(dir, 'seed.txt');
  commitAll(dir);
  const sid = session('create');
  const create = 'gh pr create --title "feat: a" --body "b"';
  const out = flow(pre(sid, dir, create), cfg);
  assert.equal(decision(out), 'deny');
  assert.match(denyReason(out), /cpr skill/);
  for (const skill of ['cpr', 'clean', 'pr-update', 'pr-ready']) {
    const other = repo('feat/a');
    const s = session(`create-${skill}`);
    flow(invoked(s, other, `plugin:${skill}`), cfg);
    assert.equal(flow(pre(s, other, create), cfg), '', skill);
  }
  flow(typed(sid, dir, '<command-name>/cpr</command-name>'), cfg);
  assert.equal(flow(pre(sid, dir, create), cfg), '');
  git(dir, 'switch', '-q', '-c', 'feat/b');
  assert.equal(decision(flow(pre(sid, dir, create), cfg)), 'deny', 'the marker belongs to the branch');
  git(dir, 'switch', '-q', 'feat/a');
  flow(post(sid, dir, create, 1), cfg);
  assert.equal(flow(pre(sid, dir, create), cfg), '', 'a failed create keeps the marker');
  flow(post(sid, dir, create, 0), cfg);
  assert.equal(decision(flow(pre(sid, dir, create), cfg)), 'deny');
  assert.equal(flow(pre(sid, dir, create), cfgFixture({ skills: [] })), '', 'no clean skill, no gate');
});

test('gh pr merge needs a review since the last merge', () => {
  const cfg = cfgFixture();
  const dir = repo('feat/m');
  write(dir, 'seed.txt');
  commitAll(dir);
  const sid = session('merge');
  const merge = 'gh pr merge --squash --delete-branch';
  const out = flow(pre(sid, dir, merge), cfg);
  assert.equal(decision(out), 'deny');
  assert.match(denyReason(out), /review skill/);
  flow(invoked(sid, dir, 'review'), cfg);
  assert.equal(flow(pre(sid, dir, merge), cfg), '');
  flow(post(sid, dir, merge, 0), cfg);
  assert.equal(decision(flow(pre(sid, dir, merge), cfg)), 'deny');
  flow(invoked(sid, dir, 'review-animations'), cfg);
  assert.equal(decision(flow(pre(sid, dir, merge), cfg)), 'deny', 'only the review skill itself opens it');
});

test('named subagents do not run outward commands; the root and forks do', () => {
  const cfg = cfgFixture();
  const dir = repo('feat/o');
  write(dir, 'seed.txt');
  commitAll(dir);
  const as = (agent_type, command) => ({ ...pre(session('outward'), dir, command), agent_id: 'sub-1', agent_type });
  const push = flow(as('worker', 'git push -u origin feat/o'), cfg);
  assert.equal(decision(push), 'deny');
  assert.match(denyReason(push), /report back/);
  assert.match(denyReason(push), /do not work around it/);
  assert.equal(decision(flow(as('worker', 'gh pr merge --squash'), cfg)), 'deny');
  assert.equal(decision(flow(as('Explore', 'cd x && gh release create v1'), cfg)), 'deny');
  assert.equal(flow(pre(session('outward'), dir, 'git push'), cfg), '', 'the root passes this check');
  assert.equal(flow(as('fork', 'git push'), cfg), '', 'a fork passes');
  assert.equal(flow(as(undefined, 'git push'), cfg), '', 'no agent_type passes');
  assert.equal(flow(as('worker', 'git status'), cfg), '');
});

const KICK = '<!-- kickoff:begin -->';
const editIn = (sid, dir, rel, extra = {}) => ({ hook_event_name: 'PreToolUse', tool_name: 'Write', session_id: sid, cwd: dir, tool_input: { file_path: path.join(dir, rel), content: 'x' }, ...extra });

test('the root cannot change code in a project that has not been through kickoff', () => {
  const cfg = cfgFixture();
  const dir = repo();
  const out = flow(editIn(session('kick'), dir, 'src/a.ts'), cfg);
  assert.equal(decision(out), 'deny');
  assert.match(denyReason(out), /kickoff skill/);
  assert.equal(flow(editIn(session('kick'), dir, 'README.md'), cfg), '', 'Markdown is not code');
  assert.equal(flow(editIn(session('kick'), dir, 'src/a.ts', { agent_id: 'sub-1' }), cfg), '', 'subagents pass');
  assert.equal(flow(editIn(session('kick'), dir, 'src/a.ts'), cfgFixture({ skills: [] })), '', 'no kickoff skill, no gate');
  // REPO_BASE can sit inside this checkout (Linux), so stop git's upward search at the fixture.
  const plain = tmp('consigliere-plain-', REPO_BASE);
  process.env.GIT_CEILING_DIRECTORIES = path.dirname(plain);
  try { assert.equal(flow(editIn(session('kick'), plain, 'a.ts'), cfg), '', 'not a repo'); } finally { delete process.env.GIT_CEILING_DIRECTORIES; }
  write(dir, 'CLAUDE.md', `# p\n${KICK}\nrules\n<!-- kickoff:end -->\n`);
  assert.equal(flow(editIn(session('kick'), dir, 'src/a.ts'), cfg), '');
});

test('session start asks for kickoff in a repo without the block', () => {
  const cfg = cfgFixture();
  const dir = repo();
  const start = (source, c = cfg) => flow({ hook_event_name: 'SessionStart', source, cwd: dir }, c);
  for (const source of ['startup', 'clear', 'resume', 'compact']) assert.match(context(start(source)), /run the kickoff skill/, source);
  assert.equal(start('fork'), '');
  assert.equal(start('startup', cfgFixture({ skills: [] })), '', 'kickoff not installed');
  write(dir, 'CLAUDE.md', KICK);
  assert.equal(start('startup'), '');
  assert.equal(flow({ hook_event_name: 'SessionStart', source: 'startup', cwd: os.tmpdir() }, cfg), '', 'not a repo');
});

test('session start after /clear names the first unticked task of the newest open plan', () => {
  const cfg = cfgFixture();
  const dir = repo();
  write(dir, 'CLAUDE.md', KICK);
  write(dir, 'plans/001-old.md', '- [x] one\n- [x] two\n');
  write(dir, 'plans/002-auth.md', '# Auth\n- [x] schema\n- [ ] login form\n- [ ] logout\n');
  write(dir, 'plans/003-done.md', '- [x] all\n');
  const out = context(flow({ hook_event_name: 'SessionStart', source: 'clear', cwd: dir }, cfg));
  assert.match(out, /002-auth\.md/);
  assert.match(out, /login form/);
  assert.doesNotMatch(out, /logout|001-old/);
  assert.doesNotMatch(out, /kickoff/);
  write(dir, 'plans/004-next.md', '- [ ] newer task\n');
  assert.match(context(flow({ hook_event_name: 'SessionStart', source: 'clear', cwd: dir }, cfg)), /newer task/);
  fs.rmSync(path.join(dir, 'plans'), { recursive: true });
  assert.equal(flow({ hook_event_name: 'SessionStart', source: 'clear', cwd: dir }, cfg), '');
});

// ---- commit-language: Turkish chat, English repo ------------------------------------------

const PROFILE = { repo_language: 'English', chat_language: 'Turkish' };
const homeWith = (profile) => {
  const home = tmp('consigliere-home-');
  if (profile !== null) {
    fs.mkdirSync(path.join(home, '.config', 'kickoff'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'kickoff', 'profile.json'), typeof profile === 'string' ? profile : JSON.stringify(profile));
  }
  return home;
};
const LANG_CFG = cfgFixture();
const langWith = (command, profile = PROFILE) => envHook(LANG, { tool_name: 'Bash', tool_input: { command } }, LANG_CFG, homeWith(profile));
const lang = (command) => langWith(command);
const blocked = (command) => lang(command) !== '';
const TURKISH = 'git commit -m "fix: rapor sayfası artık doğru toplamı gösteriyor"';

test('language gate is active only for Turkish chat with an English repo', () => {
  assert.equal(decision(langWith(TURKISH)), 'deny');
  for (const chat of ['tr', 'TR', 'turkish', 'Türkçe', ' TÜRKÇE ']) {
    assert.equal(decision(langWith(TURKISH, { repo_language: 'en', chat_language: chat })), 'deny', chat);
  }
  assert.match(denyReason(langWith(TURKISH)), /Repo text must be in English/);
  const quiet = [
    ['no profile file', null],
    ['unreadable profile', '{nope'],
    ['German chat', { repo_language: 'English', chat_language: 'German' }],
    ['Turkish repo', { repo_language: 'Turkish', chat_language: 'Turkish' }],
    ['English chat', { repo_language: 'English', chat_language: 'English' }],
    ['missing fields', {}],
  ];
  for (const [label, profile] of quiet) assert.equal(langWith(TURKISH, profile), '', label);
});

test('language gate no longer depends on rules/communication.md', () => {
  const cfg = cfgFixture(); // carries no communication.md
  assert.equal(decision(envHook(LANG, { tool_name: 'Bash', tool_input: { command: TURKISH } }, cfg, homeWith(PROFILE))), 'deny');
});

// The English detector itself, run with a profile that activates it.
test('language gate blocks real Turkish commit subjects', () => {
  // Taken verbatim from this user's own history — the leak the hook exists for.
  const subjects = [
    "fix(api): market change_percent taşması fiyat batch'ini düşürmesin",
    'revert: next 16.3.0 denemesi ve docker tanı adımları geri alındı',
    "chore: yedekleme betikleri ve geri yukleme runbook'u",
  ];
  for (const s of subjects) assert.ok(blocked(`git commit -m "${s}"`), s);
});

test('language gate misses diacritic-free Turkish, and that is the accepted trade', () => {
  // `devir isleri ekrani` carries no ğ/ş/ı and no scored suffix. Catching it would need
  // signals that also fire on English, and a false positive is the failure mode that
  // gets a hook disabled.
  assert.equal(lang('git commit -m "feat(web): devir isleri ekrani"'), '');
});

test('language gate leaves English alone', () => {
  const subjects = [
    'feat(api): add retry budget to the pricing batch',
    'fix: guard against a missing session id in the gate hook',
    'refactor(web): split the settings form into smaller components',
    'chore: bump node to 24 and regenerate the lockfile',
  ];
  for (const s of subjects) assert.equal(lang(`git commit -m "${s}"`), '', s);
});

test('language gate scores every -m, not just the subject', () => {
  const out = lang('git commit -m "feat: add the export button" -m "bu ekran icin gerekli bir degisiklik"');
  assert.equal(JSON.parse(out).hookSpecificOutput.permissionDecision, 'deny');
});

test('language gate reads a heredoc body', () => {
  assert.ok(blocked(`gh pr create --title "feat: export" --body "$(cat <<'EOF'
Rapor sayfası artık toplamları doğru hesaplıyor ve dışa aktarım çalışıyor.
EOF
)"`));
});

test('language gate exempts quoted product copy', () => {
  // The language rule keeps user-facing strings in the product's locale, so an
  // English body may legitimately quote Turkish UI text.
  assert.equal(lang(`git commit -m "feat(web): add the export toast" -m "The button now shows 'Rapor indiriliyor, lütfen bekleyin' while the file is built."`), '');
});

test('language gate fails open on text it cannot read', () => {
  // -F/--body-file point at a file the hook never opens. Passing beats guessing.
  assert.equal(lang('git commit -F /tmp/message.txt'), '');
  assert.equal(lang('gh pr create --body-file /tmp/body.md'), '');
});

test('language gate does not read all-caps acronyms as Turkish stopwords', () => {
  // Turkish lowercasing maps I to ı, so `MI` and `BU` land straight in the stopword set.
  assert.equal(lang('git commit -m "docs: add the MI runbook" -m "BU and MI dashboards are linked"'), '');
});

test('language gate extracts a quoted heredoc once, not twice', () => {
  // `--body "$(cat <<EOF …)"` matches both passes; scoring it twice halves the threshold.
  assert.equal(lang(`gh pr create --title "feat: export" --body "$(cat <<'EOF'
Adds the export button ve nothing else changes here.
EOF
)"`), '');
});

test('language gate covers the other ways a message reaches the repo', () => {
  // `git -C` is routine in an agent session, where cwd resets between calls.
  assert.ok(blocked('git -C /Users/x/proj commit -m "fix: rapor sayfası artık doğru toplamı gösteriyor"'));
  assert.ok(blocked('gh pr edit 12 --body "bu değişiklik raporlama ekranını düzeltiyor"'));
  assert.ok(blocked('git tag -a v1.2.0 -m "sürüm notları ve düzeltmeler burada"'));
  assert.ok(blocked('git -C /Users/x/proj tag -a v1.2.0 -m "sürüm notları ve düzeltmeler burada"'));
  // A tag command with nothing to score exits before the language pass.
  assert.equal(lang('git tag v1.2.0'), '');
});

test('language gate ignores commands that are not a commit or a PR', () => {
  assert.equal(lang('git log --oneline -m 5'), '');
  assert.equal(lang('echo "bu bir türkçe cümledir ve engellenmemeli"'), '');
});

// ---- unchanged hooks ----------------------------------------------------------------------


test('payload probe appends what the gate would read, and marks a payload it cannot parse', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'consigliere-probe-'));
  homes.push(dir);
  const log = path.join(dir, 'probe.log');
  const probe = (input) => execFileSync(process.execPath, [PROBE, log], { input, encoding: 'utf8' });

  assert.equal(probe(JSON.stringify({ agent_id: 'sub-1', agent_type: 'general-purpose', ...rootBash('echo consig-sub-probe') })), '');
  assert.equal(probe('not json'), '');

  const records = fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(records, [
    { agent_id: 'sub-1', agent_type: 'general-purpose', tool_name: 'Bash', command: 'echo consig-sub-probe' },
    { parse_error: true },
  ]);
});



// The hook reads one fixed path, so a HOME override is the only way to isolate it.
function update(state, env = {}, payload = { source: 'startup' }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'consigliere-update-'));
  homes.push(home);
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  if (state) fs.writeFileSync(path.join(home, '.claude', '.consigliere-state.json'), JSON.stringify(state));
  // The opt-outs are cleared from the inherited env, not merged into it: this suite runs
  // on a machine whose own settings.json sets CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC.
  const base = { ...process.env, HOME: home, USERPROFILE: home };
  delete base.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
  delete base.CONSIGLIERE_NO_UPDATE_CHECK;
  // The hook resolves its state file through CLAUDE_CONFIG_DIR now, so an inherited one
  // would send it to the author's real install instead of this fixture.
  delete base.CLAUDE_CONFIG_DIR;
  const out = execFileSync(process.execPath, [UPDATE], {
    // a string payload goes to stdin verbatim, which is how the unparseable case is staged
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8', env: { ...base, ...env },
  });
  return { out, state: JSON.parse(fs.readFileSync(path.join(home, '.claude', '.consigliere-state.json'), 'utf8')) };
}

test('update check announces a newer tag and stays quiet otherwise', () => {
  const fresh = () => Date.now();
  assert.match(update({ version: 'v1.0.0', latest: 'v1.2.0', repo: '/x', checkedAt: fresh() }).out, /v1\.2\.0 is available/);
  assert.equal(update({ version: 'v1.2.0', latest: 'v1.2.0', repo: '/x', checkedAt: fresh() }).out, '');
  // A tag that predates the installed one must not read as an update.
  assert.equal(update({ version: 'v1.2.0', latest: 'v1.0.0', repo: '/x', checkedAt: fresh() }).out, '');
  // The repo carries a `v1-sol` tag from an older era; it is unsortable on purpose.
  assert.equal(update({ version: 'v1.0.0', latest: 'v1-sol', repo: '/x', checkedAt: fresh() }).out, '');
  // 10.0.0 beats 9.0.0 — the reason this compares numbers rather than strings.
  assert.match(update({ version: 'v9.0.0', latest: 'v10.0.0', repo: '/x', checkedAt: fresh() }).out, /v10\.0\.0 is available/);
  // install.mjs records VERSION without the `v` that the tags carry.
  assert.match(update({ version: '1.0.0', latest: 'v1.1.0', repo: '/x', checkedAt: fresh() }).out, /v1\.1\.0 is available/);
  assert.equal(update({ version: '1.1.0', latest: 'v1.1.0', repo: '/x', checkedAt: fresh() }).out, '');
});

// The probe's verdict is only about the build it ran against, so a newer Claude Code makes it
// stale — and nothing else in a session would say so.
test('update check reports a Claude Code installed since the gate probe ran', () => {
  const probe = { at: '2026-01-01T00:00:00.000Z', claudeVersion: '2.1.263 (Claude Code)' };
  const base = { version: '1.0.0', repo: '/x', checkedAt: Date.now(), probe };

  const drifted = update({ ...base, claudeVersion: '2.2.0 (Claude Code)' }).out;
  assert.match(JSON.parse(drifted).systemMessage, /Claude Code 2\.2\.0 \(Claude Code\) installed since the gate probe ran on 2\.1\.263 \(Claude Code\)/);

  assert.equal(update({ ...base, claudeVersion: probe.claudeVersion }).out, '', 'the same build needs no re-probe');
  assert.equal(update({ ...base, claudeVersion: '2.2.0 (Claude Code)', probe: undefined }).out, '', 'a probe that never ran is the doctor\'s warning, not a session banner');
});

// The child asks for the version the probe verdict is about. It merges into a state file it
// re-read, so a file removed meanwhile must not come back holding only a version string.
test('the update-check child records the Claude Code version onto a state file that is still there', { skip: process.platform === 'win32' && 'the stub on PATH is a shell script' }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'consigliere-update-'));
  homes.push(home);
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho "9.9.9 (Claude Code)"\n');
  fs.chmodSync(path.join(bin, 'claude'), 0o755);
  const statePath = path.join(home, '.claude', '.consigliere-state.json');
  // No repo key, so the child never reaches `git ls-remote`.
  const child = () => execFileSync(process.execPath, [UPDATE, '--child'], {
    encoding: 'utf8', env: { PATH: bin, HOME: home, USERPROFILE: home },
  });

  child();
  assert.equal(fs.existsSync(statePath), false, 'a read that found nothing must not become a write');

  fs.writeFileSync(statePath, JSON.stringify({ version: '1.0.0' }));
  child();
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(state.claudeVersion, '9.9.9 (Claude Code)');
  assert.equal(state.version, '1.0.0', 'the rest of the state file survives the write');
});

// Only the user can run the command, so the notice has to reach the user directly rather
// than through the model — and a user-visible line must not reappear inside a session it
// has already interrupted once.
test('update check speaks to the user, and only when the session is a new one', () => {
  const newer = { version: 'v1.0.0', latest: 'v1.2.0', repo: '/x', checkedAt: Date.now() };

  const out = JSON.parse(update(newer).out);
  assert.match(out.systemMessage, /Run \/consig-upgrade\./);
  assert.equal(out.hookSpecificOutput, undefined, 'nothing goes to the model any more');

  assert.match(update(newer, {}, { source: 'clear' }).out, /consig-upgrade/, '/clear starts a fresh context');
  assert.match(update(newer, {}, '').out, /consig-upgrade/, 'a payload it cannot read still shows the notice');
  for (const source of ['resume', 'fork', 'compact']) {
    assert.equal(update(newer, {}, { source }).out, '', `${source} continues a session that already saw it`);
  }
});

test('update check stamps the clock itself, so a failing check still waits out the day', () => {
  // If only a successful fetch advanced checkedAt, an offline machine would spawn a
  // doomed child on every single session.
  const { state } = update({ version: 'v1.0.0', repo: '/nonexistent', checkedAt: 0 });
  assert.ok(Date.now() - state.checkedAt < 60_000);
});

test('update check stands down when it is told to, or has nothing to compare', () => {
  const stale = { version: 'v1.0.0', latest: 'v2.0.0', repo: '/x', checkedAt: 0 };
  assert.equal(update(stale, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }).out, '');
  assert.equal(update(stale, { CONSIGLIERE_NO_UPDATE_CHECK: '1' }).out, '');
  assert.equal(update({ latest: 'v2.0.0', repo: '/x' }).out, '', 'no recorded version means nothing to compare');
});

const ratio = (cfg, file, tool_input) => envHook(RATIO, { tool_input: { file_path: file, ...tool_input } }, cfg);
const HEAVY = '// what this does\n// and how\n// and when\nconst x = 1;\nconst y = 2;\n';

test('comment ratio nudges a comment-heavy edit', () => {
  const cfg = cfgFixture();
  const out = JSON.parse(ratio(cfg, '/x/proj/a.ts', { content: HEAVY }));
  assert.match(out.hookSpecificOutput.additionalContext, /COMMENT BUDGET: this edit landed 3 comment lines against 2/);
  // Edit and MultiEdit carry the text under different keys.
  assert.match(ratio(cfg, '/x/proj/a.ts', { new_string: HEAVY }), /COMMENT BUDGET/);
  assert.match(ratio(cfg, '/x/proj/a.py', { edits: [{ new_string: '# a\n# b\n# c\nx = 1\ny = 2\n' }] }), /COMMENT BUDGET/);
});

test('comment ratio stays silent below the bar', () => {
  const cfg = cfgFixture();
  assert.equal(ratio(cfg, '/x/proj/a.ts', { content: 'const a = 1;\nconst b = 2;\n// why: guards the id\nconst c = 3;\nconst d = 4;\n' }), '', 'code-heavy');
  assert.equal(ratio(cfg, '/x/proj/a.ts', { content: '// a\n// b\n// c\n' }), '', 'a deliberate comment insert is below the size floor');
  assert.equal(ratio(cfg, '/x/proj/notes.md', { content: HEAVY }), '', 'not a code file');
  assert.equal(ratio(cfg, '/x/proj/a.py', { content: '#!/usr/bin/env python\nx = 1\n' }), '', 'a shebang is not a comment');
  assert.equal(ratio(cfg, '/x/proj/a.c', { content: 'int f() {\n*p = x;\n*q = y;\n*r = z;\nreturn 0;\n}\n' }), '', 'C dereferences are not comments');
  assert.equal(ratio(cfgFixture({ discipline: false }), '/x/proj/a.ts', { content: HEAVY }), '', 'no rule file, no nudge');
});
