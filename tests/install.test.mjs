// The installer overwrites files in a HOME it does not own. These tests pin the one
// promise that makes that safe: anything you customized is backed up before it goes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { STATE_FILE, HOOK_FILES, OBSOLETE_HOOK_FILES, AGENT_FILES, DEFAULT_RULES, FAMIGLIA_HOOKS, RELEASE_PERMISSIONS, RECOMMENDED_ENV, RECOMMENDED_SETTINGS, hookCommand, skillFiles, findPython } from '../manifest.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// The Windows runner has `python` or `py`, not always `python3`: use the interpreter the installer would.
const PY = findPython() ?? 'python3';
const INSTALL = path.join(REPO, 'install.mjs');
const temps = [];

test.after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function temp(prefix = 'consigliere-install-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

// CLAUDE_CONFIG_DIR is blanked, not inherited: the installer honors it now, so a machine
// that sets it would have every case below writing into the author's real install. HOME is
// a temp dir too, which is also where the profile (~/.config/kickoff) goes.
const envFor = (home, env = {}) => ({ ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: '', ...env });
function install(home = null, flags = [], env = {}) {
  const dir = home ?? temp();
  execFileSync(process.execPath, [INSTALL, ...flags], { env: envFor(dir, env), stdio: 'pipe' });
  return dir;
}

const read = (p) => fs.readFileSync(p, 'utf8');
const write = (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const hookPath = (home, f) => path.join(home, '.claude', 'hooks', f);
const agentPath = (home, f) => path.join(home, '.claude', 'agents', f);
const rulePath = (home, f) => path.join(home, '.claude', 'rules', f);
// consigliere's own skill: in every checkout, whatever famiglia ships
const skillPath = (home, f) => path.join(home, '.claude', 'skills', 'consig-upgrade', f);
const statePathOf = (home) => path.join(home, '.claude', STATE_FILE);
const settingsPathOf = (home) => path.join(home, '.claude', 'settings.json');
const profilePathOf = (home) => path.join(home, '.config', 'kickoff', 'profile.json');
// git's blob hash, which is what the state file records per installed file
const blobHash = (text) => crypto.createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');
// every file under dir, relative, forward slashes
const filesUnder = (dir) => (fs.existsSync(dir)
  ? fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile()).map((f) => f.replace(/\\/g, '/'))
  : []);

// Honoring it in only some places is worse than ignoring it: files land where Claude Code
// never looks while the doctor, reading the same wrong path, reports a healthy install.
test('installs into CLAUDE_CONFIG_DIR and leaves ~/.claude untouched', () => {
  const home = temp();
  const configured = temp('consigliere-config-');

  install(home, [], { CLAUDE_CONFIG_DIR: configured });

  assert.ok(fs.existsSync(path.join(configured, 'hooks', HOOK_FILES[0])), 'hooks go to the configured dir');
  assert.ok(fs.existsSync(path.join(configured, 'agents', AGENT_FILES[0])), 'so does the agent');
  assert.equal(fs.existsSync(path.join(home, '.claude')), false, 'and nothing is written to ~/.claude');

  const settings = JSON.parse(read(path.join(configured, 'settings.json')));
  const registered = settings.hooks.UserPromptSubmit
    .some((b) => b.hooks.some((h) => h.command === hookCommand(path.join(configured, 'hooks'), 'flow-gate.mjs')));
  assert.ok(registered, 'the registered command must point at the configured hooks dir');
  assert.ok(fs.existsSync(path.join(configured, STATE_FILE)), 'and the state file goes with them');
});

// Upgrading is the only way to end up with an entry the manifest no longer lists, and
// upgrading runs this installer — so the installer is where it has to be healed.
test('removes a stale entry it once wrote and keeps a hook of yours on the same matcher', () => {
  const home = install();
  const settingsPath = settingsPathOf(home);
  const hooks = path.join(home, '.claude', 'hooks');
  const settings = JSON.parse(read(settingsPath));
  // exactly what the previous release registered, next to two entries that must survive:
  // a hook of the user's own, and a wrapper of theirs around one of our scripts
  // `Glob` because the fixture has to sit on a matcher the manifest does not claim
  settings.hooks.PreToolUse.push({
    matcher: 'Glob',
    hooks: [
      { type: 'command', command: hookCommand(hooks, 'orchestrator-gate.mjs') },
      { type: 'command', command: 'node /somewhere/else/my-own-hook.mjs' },
      { type: 'command', command: `node /my/shim.mjs ${path.join(hooks, 'orchestrator-gate.mjs')}` },
    ],
  });
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));

  install(home);

  const after = JSON.parse(read(settingsPath));
  const block = after.hooks.PreToolUse.find((b) => b.matcher === 'Glob');
  const commands = block.hooks.map((h) => h.command);
  assert.equal(commands.includes(hookCommand(hooks, 'orchestrator-gate.mjs')), false, 'the stale entry must be gone');
  assert.equal(commands.length, 2, 'both of the user\'s entries must survive');
  const listed = after.hooks.PreToolUse.find((b) => b.matcher === 'Edit|Write|MultiEdit');
  assert.ok(listed.hooks.some((h) => h.command === hookCommand(hooks, 'orchestrator-gate.mjs')), 'the listed entry must stay');
});

// The gate used to watch Bash too; an entry left there would keep a retired job running.
test('prunes the entries of the hooks this version dropped', () => {
  const home = install();
  const settingsPath = settingsPathOf(home);
  const hooks = path.join(home, '.claude', 'hooks');
  const settings = JSON.parse(read(settingsPath));
  settings.hooks.PreToolUse.push({ matcher: 'Read', hooks: [{ type: 'command', command: hookCommand(hooks, 'read-gate.mjs') }] });
  const bash = settings.hooks.PreToolUse.find((b) => b.matcher === 'Bash');
  bash.hooks.push({ type: 'command', command: hookCommand(hooks, 'git-discipline.mjs') }, { type: 'command', command: hookCommand(hooks, 'orchestrator-gate.mjs') });
  settings.hooks.PostToolUse.push({ matcher: 'ExitPlanMode', hooks: [{ type: 'command', command: hookCommand(hooks, 'plan-capture.mjs') }] });
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));

  install(home);

  const after = JSON.parse(read(settingsPath));
  const text = JSON.stringify(after);
  for (const gone of ['read-gate', 'git-discipline', 'plan-capture']) assert.equal(text.includes(gone), false, `${gone} should be unregistered`);
  const bashCommands = after.hooks.PreToolUse.filter((b) => b.matcher === 'Bash').flatMap((b) => b.hooks.map((h) => h.command));
  assert.equal(bashCommands.includes(hookCommand(hooks, 'orchestrator-gate.mjs')), false, 'the gate no longer sits on Bash');
});

// A name dropped from HOOK_FILES leaves an orphan that nothing removes and doctor no
// longer inspects, so the installer has to sweep it by name.
test('deletes a hook an earlier version shipped, keeping a backup of it', () => {
  const home = install();
  const stale = hookPath(home, OBSOLETE_HOOK_FILES[0]);
  fs.writeFileSync(stale, 'old release\n');

  install(home);

  assert.equal(fs.existsSync(stale), false, 'the obsolete hook must be gone');
  assert.equal(read(`${stale}.consigliere.bak`), 'old release\n', 'and recoverable from the .bak');
});

test('leaves a block empty of our entries out of settings.json entirely', () => {
  const home = install();
  const settingsPath = settingsPathOf(home);
  const hooks = path.join(home, '.claude', 'hooks');
  const settings = JSON.parse(read(settingsPath));
  settings.hooks.PreToolUse.push({ matcher: 'Glob', hooks: [{ type: 'command', command: hookCommand(hooks, 'orchestrator-gate.mjs') }] });
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));

  install(home);

  const after = JSON.parse(read(settingsPath));
  assert.equal(after.hooks.PreToolUse.some((b) => b.matcher === 'Glob'), false, 'no {matcher, hooks: []} litter');
});

// Skills are not listed by name any more: whatever skills/ holds is installed. copyAll()
// has to create each file's directory, and a skill that is a script bundle is only useful
// with every file in it.
test('installs every skill file, nested ones included, bytes intact', () => {
  const home = install();

  const skills = skillFiles(REPO);
  assert.ok(Object.keys(skills).length > 10, 'the clone must ship skills for this to mean anything');
  for (const [skill, files] of Object.entries(skills)) {
    for (const f of files) {
      const installed = path.join(home, '.claude', 'skills', skill, f);
      assert.ok(fs.existsSync(installed), `skills/${skill}/${f} should be installed`);
      assert.ok(fs.readFileSync(installed).equals(fs.readFileSync(path.join(REPO, 'skills', skill, f))), `skills/${skill}/${f} must match this repo byte for byte`);
    }
  }
});

test('installs the seven agents, the famiglia hooks and only the default rules', () => {
  const home = install();
  const claude = path.join(home, '.claude');

  assert.equal(AGENT_FILES.length, 7);
  for (const f of AGENT_FILES) assert.ok(fs.existsSync(path.join(claude, 'agents', f)), `agents/${f}`);
  for (const [, , script] of FAMIGLIA_HOOKS) {
    assert.ok(fs.readFileSync(path.join(claude, 'hooks', 'famiglia', script)).equals(fs.readFileSync(path.join(REPO, 'hooks', 'famiglia', script))), script);
  }
  assert.deepEqual(filesUnder(path.join(claude, 'rules')).sort(), [...DEFAULT_RULES].sort());
});

// Upgrading is `git pull && node install.mjs` with no flags, so a flag that only lived in
// argv would drop the optional assets on the first upgrade and leave them to go stale.
test('remembers the release-permissions opt-in, and drops flags this version no longer has', () => {
  const home = install(null, ['--with-release-permissions']);
  const settingsPath = settingsPathOf(home);
  const settings = JSON.parse(read(settingsPath));
  settings.permissions.allow = settings.permissions.allow.filter((rule) => rule !== RELEASE_PERMISSIONS[0]);
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  // what a 2.x install remembered
  const state = JSON.parse(read(statePathOf(home)));
  fs.writeFileSync(statePathOf(home), JSON.stringify({ ...state, flags: ['--with-workflow', '--with-merge-readiness', '--with-release-permissions'] }));

  const run = spawnSync(process.execPath, [INSTALL], { env: envFor(home), encoding: 'utf8' });

  assert.equal(run.status, 0);
  assert.deepEqual(JSON.parse(read(statePathOf(home))).flags, ['--with-release-permissions']);
  assert.equal(run.stderr, '', 'the dropped flags are dropped without a word');
  assert.ok(JSON.parse(read(settingsPath)).permissions.allow.includes(RELEASE_PERMISSIONS[0]), 'and a rule removed by hand comes back');
});

test('--with-release-permissions writes every release allow rule into settings.json', () => {
  const home = install(null, ['--with-release-permissions']);

  const settings = JSON.parse(read(settingsPathOf(home)));
  assert.deepEqual(settings.permissions.allow, RELEASE_PERMISSIONS);
});

// The list is the user's file once written: rewriting it would drop entries nobody here
// knows the reason for.
test('adds only the missing release allow rules and keeps the ones you had', () => {
  const home = install();
  const settingsPath = settingsPathOf(home);
  const settings = JSON.parse(read(settingsPath));
  settings.permissions = { allow: ['Bash(rsync:*)', RELEASE_PERMISSIONS[1]] };
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));

  install(home, ['--with-release-permissions']);

  const { allow } = JSON.parse(read(settingsPath)).permissions;
  assert.deepEqual(allow.slice(0, 2), ['Bash(rsync:*)', RELEASE_PERMISSIONS[1]], 'your entries keep their place');
  assert.deepEqual([...new Set(allow)], allow, 'and nothing is added twice');
  for (const rule of RELEASE_PERMISSIONS) assert.ok(allow.includes(rule), `${rule} should be there`);
});

// Rewriting a shape this installer does not know would destroy whatever you meant by it,
// so the run says so and moves on rather than guessing.
test('skips a permissions block of another shape and leaves settings.json as it was', () => {
  const home = install();
  const settingsPath = settingsPathOf(home);
  const settings = JSON.parse(read(settingsPath));
  settings.permissions = { allow: 'Bash(git push:*)' };
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  const before = read(settingsPath);

  const run = spawnSync(process.execPath, [INSTALL, '--with-release-permissions'], { env: envFor(home), encoding: 'utf8' });

  assert.equal(run.status, 0, 'the rest of the install must still finish');
  assert.match(run.stderr, /"permissions" block this installer does not recognize/);
  assert.equal(read(settingsPath), before, 'and the file must be byte for byte what you wrote');
});

test('a default install writes no permissions block at all', () => {
  const home = install();

  const settings = JSON.parse(read(settingsPathOf(home)));
  assert.equal('permissions' in settings, false);
});

test('fills in the recommended settings and never overwrites a value of yours', () => {
  const home = install();
  const settingsPath = settingsPathOf(home);
  const first = JSON.parse(read(settingsPath));
  for (const [key, value] of Object.entries(RECOMMENDED_ENV)) assert.equal(first.env[key], value, `env.${key}`);
  for (const [key, value] of Object.entries(RECOMMENDED_SETTINGS)) assert.deepEqual(first[key], value, key);

  const [envKey] = Object.keys(RECOMMENDED_ENV);
  first.env[envKey] = 'mine';
  first.model = 'mine';
  fs.writeFileSync(settingsPath, JSON.stringify(first, null, 2));

  install(home);

  const after = JSON.parse(read(settingsPath));
  assert.equal(after.env[envKey], 'mine', 'an env value you set must survive a reinstall');
  assert.equal(after.model, 'mine', 'a setting you set must survive a reinstall');
});

// skillOverrides is one object holding a choice per skill: filling it as a whole would
// either overwrite the entries you made or skip ours the moment you made one.
test('merges skillOverrides per skill and keeps the entry you set yourself', () => {
  const home = temp();
  write(settingsPathOf(home), JSON.stringify({ skillOverrides: { cro: 'off', 'my-skill': 'user-invocable-only' } }));

  install(home);

  const { skillOverrides } = JSON.parse(read(settingsPathOf(home)));
  assert.equal(skillOverrides.cro, 'off', 'your entry wins over the recommendation');
  assert.equal(skillOverrides['my-skill'], 'user-invocable-only', 'an entry for a skill we do not name is untouched');
  assert.equal(skillOverrides.copywriting, 'name-only', 'and the rest are filled in');
  assert.equal(Object.keys(skillOverrides).length, Object.keys(RECOMMENDED_SETTINGS.skillOverrides).length + 1);

  const settings = JSON.parse(read(settingsPathOf(home)));
  delete settings.skillOverrides.schema;
  fs.writeFileSync(settingsPathOf(home), JSON.stringify(settings));
  install(home);
  assert.equal(JSON.parse(read(settingsPathOf(home))).skillOverrides.schema, 'name-only', 'a later run fills the one that went missing');
  assert.equal(JSON.parse(read(settingsPathOf(home))).skillOverrides.cro, 'off');
});

// `key in target` throws on a primitive, so an env of the wrong type would take the
// installer down after it had already copied files and rewritten hooks.
test('survives an env that is not an object, and leaves it as you wrote it', () => {
  const home = install();
  const settingsPath = settingsPathOf(home);
  const settings = JSON.parse(read(settingsPath));
  settings.env = 'not an object';
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));

  install(home);

  const after = JSON.parse(read(settingsPath));
  assert.equal(after.env, 'not an object', 'the installer must not rewrite it');
  assert.ok(after.hooks.PreToolUse.length, 'the rest of the merge must still have happened');
});

test('backs up settings.json when the merge changes it, and not when it does not', () => {
  const home = install();
  const settingsPath = settingsPathOf(home);
  const bak = `${settingsPath}.consigliere.bak`;
  fs.rmSync(bak, { force: true });

  install(home);
  assert.equal(fs.existsSync(bak), false, 'a merge that changes nothing must not touch the backup');

  const settings = JSON.parse(read(settingsPath));
  settings.hooks.PreToolUse = [];
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  const before = read(settingsPath);

  install(home);

  assert.equal(read(bak), before, 'the backup must hold what the merge replaced');
});

// Upgrading is `git pull && node install.mjs`, so without the pin a deliberate local edit
// is restored to this repo's copy on every run, leaving only a .bak behind.
test('leaves a pinned file alone instead of restoring this repo\'s copy', () => {
  const home = install();
  const pin = `agents/${AGENT_FILES.at(-1)}`;
  const target = path.join(home, '.claude', pin);
  const statePath = statePathOf(home);
  fs.writeFileSync(statePath, JSON.stringify({ ...JSON.parse(read(statePath)), pins: [pin] }));
  fs.writeFileSync(target, 'my own reviewer\n');

  install(home);

  assert.equal(read(target), 'my own reviewer\n', 'the pinned file must survive the install');
  assert.equal(fs.existsSync(`${target}.consigliere.bak`), false, 'nothing overwrote it, so there is nothing to back up');
  assert.deepEqual(JSON.parse(read(statePath)).pins, [pin], 'and the pin survives the state rewrite');
});

// A safety hook that is registered but cannot start fails without blocking anything, so
// the install refuses to go ahead rather than leave the guard silently off.
test('aborts with a plain message and installs nothing when there is no Python', () => {
  const home = temp();
  const emptyPath = temp('consigliere-nopython-');

  const run = spawnSync(process.execPath, [INSTALL], { env: envFor(home, { PATH: emptyPath }), encoding: 'utf8' });

  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Python 3\.9 or newer was not found, so nothing was installed/);
  assert.match(run.stderr, /xcode-select --install/);
  assert.match(run.stderr, /winget install Python\.Python\.3\.12/);
  assert.deepEqual(fs.readdirSync(home), [], 'neither the config dir nor the profile was written');
});

// Registered with the interpreter's absolute path, not whatever `python3` means later.
test('registers the famiglia hooks with the absolute interpreter path', () => {
  const home = install();

  const settings = JSON.parse(read(settingsPathOf(home)));
  const guard = settings.hooks.PreToolUse.find((b) => b.matcher === 'Bash' && b.hooks.some((h) => h.command.includes('hooks/famiglia/guard.py')));
  const stop = settings.hooks.Stop.find((b) => b.hooks.some((h) => h.command.includes('hooks/famiglia/stop-check.py')));
  const python = guard.hooks[0].command.split(' ')[0];
  assert.ok(path.isAbsolute(python), `${python} must be absolute`);
  assert.equal(stop.hooks[0].command.split(' ')[0], python);
  assert.match(stop.hooks[0].command, / --enforce$/);
  assert.equal(guard.hooks[0].timeout, 10);
});

// A second handler would run the guard twice on every command, and famiglia's own
// /kickoff would add its handler next to ours if it did not recognise ours.
test('registers the famiglia hooks once, however often it runs and whoever got there first', () => {
  const count = (home, event, name) => JSON.parse(read(settingsPathOf(home))).hooks[event]
    // kickoff's installer writes Windows paths with backslashes; ours recognises either form, so count both
    .flatMap((b) => b.hooks).filter((h) => h.command.replace(/\\/g, '/').includes(`hooks/famiglia/${name}`)).length;
  const home = install();
  install(home);
  assert.equal(count(home, 'PreToolUse', 'guard.py'), 1);
  assert.equal(count(home, 'Stop', 'stop-check.py'), 1);

  // famiglia's own installer, run first on a fresh home: ours must recognise its entries
  const other = temp();
  execFileSync(PY, [path.join(REPO, 'skills', 'kickoff', 'scripts', 'install-hooks.py')], { env: envFor(other), stdio: 'pipe' });
  install(other);
  assert.equal(count(other, 'PreToolUse', 'guard.py'), 1);
  assert.equal(count(other, 'Stop', 'stop-check.py'), 1);

  // and the other way round: kickoff finds nothing left to do after ours
  const plan = execFileSync(PY, [path.join(REPO, 'skills', 'kickoff', 'scripts', 'install-hooks.py'), '--dry-run'], { env: envFor(home), encoding: 'utf8' });
  assert.match(plan, /Nothing to do/);
});

// What famiglia's profile.py writes, key for key and byte for byte, so /kickoff reads the
// answers as its own.
test('writes the kickoff profile in profile.py\'s shape from flags only, never from a guess', () => {
  const flagged = install(null, ['--chat-language', 'Turkish', '--repo-language=German']);
  assert.equal(read(profilePathOf(flagged)), JSON.stringify({ chat_language: 'Turkish', repo_language: 'German' }, null, 2) + '\n');

  // no terminal and no flag: a guess would pass for an answer and /kickoff would never ask
  const detected = install(null, [], { LANG: 'de_DE.UTF-8' });
  assert.equal(fs.existsSync(profilePathOf(detected)), false, 'nothing known, nothing written');

  const one = install(null, ['--chat-language', 'Turkish'], { LANG: 'de_DE.UTF-8' });
  assert.deepEqual(JSON.parse(read(profilePathOf(one))), { chat_language: 'Turkish' }, 'only what the flags provided');
  const shown = spawnSync(PY, [path.join(REPO, 'skills', 'kickoff', 'scripts', 'profile.py'), 'show'], { env: envFor(one), encoding: 'utf8' });
  assert.match(shown.stdout, /needs-profile/, 'profile.py still calls it incomplete, so /kickoff asks for the rest');
});

test('says that /kickoff will ask when a non-interactive install is given no profile flags', () => {
  const out = execFileSync(process.execPath, [INSTALL], { env: envFor(temp()), encoding: 'utf8', stdio: 'pipe' });
  assert.match(out, /\/kickoff will ask/);
});

test('leaves a complete profile alone, and fills only the field the flags provide', () => {
  const complete = temp();
  const original = '{"chat_language":   "French",\n "repo_language": "Spanish", "other": 1}';
  write(profilePathOf(complete), original);

  install(complete, ['--chat-language', 'Turkish'], { LANG: 'de_DE.UTF-8' });
  assert.equal(read(profilePathOf(complete)), original, 'not rewritten, not even re-indented');

  const partial = temp();
  write(profilePathOf(partial), JSON.stringify({ chat_language: '', repo_language: 'Italian', other: 1 }));
  install(partial, ['--chat-language', 'Turkish'], { LANG: 'tr_TR.UTF-8' });
  assert.deepEqual(JSON.parse(read(profilePathOf(partial))), { chat_language: 'Turkish', repo_language: 'Italian', other: 1 });
});

// Files from a 2.x install carry no list, so the list generated from its last release
// stands in. A skill that left would otherwise stay installed under its old name for ever.
test('upgrading from 2.x removes the skills this version dropped and backs up your edits outside skills/', () => {
  const home = temp();
  const claude = path.join(home, '.claude');
  // what a 2.x install left: no `files` in the state, one skill you edited, one you did not
  write(statePathOf(home), JSON.stringify({ version: '2.16.0', repo: REPO, flags: ['--with-workflow'] }));
  write(path.join(claude, 'skills', 'grill-me', 'SKILL.md'), 'my edited grill-me\n');
  write(path.join(claude, 'skills', 'ralph-protocol', 'SKILL.md'), 'my edited ralph\n');
  write(path.join(claude, 'skills', 'my-own-skill', 'SKILL.md'), 'not from consigliere\n');
  write(path.join(claude, 'rules', 'workflow.md'), 'old rule\n');

  install(home);

  const shipped = new Set(Object.keys(skillFiles(REPO)));
  for (const gone of ['grill-me', 'ralph-protocol']) {
    assert.equal(fs.existsSync(path.join(claude, 'skills', gone)), false, `skills/${gone} is removed`);
    assert.equal(read(path.join(claude, '.consigliere-backup', 'skills', gone, 'SKILL.md')).startsWith('my edited'), true, `${gone} is backed up`);
  }
  // a backup beside the skill, in a directory of its own, would still load as a skill
  const loaded = filesUnder(path.join(claude, 'skills')).filter((f) => f.endsWith('SKILL.md')).map((f) => f.split('/')[0]);
  for (const name of loaded) assert.ok(shipped.has(name) || name === 'my-own-skill', `skills/${name} is not a skill anything ships`);
  assert.equal(read(path.join(claude, 'skills', 'my-own-skill', 'SKILL.md')), 'not from consigliere\n', 'your own skill is untouched');
  assert.equal(fs.existsSync(path.join(claude, 'rules', 'workflow.md')), false);
  assert.equal(read(path.join(claude, 'rules', 'workflow.md.consigliere.bak')), 'old rule\n');
});

// An unmodified file needs no backup: it is exactly what git holds for v2.16.0.
test('upgrading from 2.x leaves no backup for a file you never touched', { skip: !gitBlob('skills/grill-me/SKILL.md') }, () => {
  const home = temp();
  const claude = path.join(home, '.claude');
  write(statePathOf(home), JSON.stringify({ version: '2.16.0', repo: REPO, flags: [] }));
  write(path.join(claude, 'skills', 'grill-me', 'SKILL.md'), gitBlob('skills/grill-me/SKILL.md'));
  write(path.join(claude, 'skills', 'review', 'SKILL.md'), gitBlob('skills/review/SKILL.md'));
  write(path.join(claude, 'hooks', 'read-gate.mjs'), gitBlob('hooks/read-gate.mjs'));
  write(path.join(claude, 'rules', 'workflow.md'), gitBlob('rules/workflow.md'));

  install(home);

  for (const f of ['hooks/read-gate.mjs', 'rules/workflow.md']) {
    assert.equal(fs.existsSync(path.join(claude, f)), false, `${f} is removed`);
    assert.equal(fs.existsSync(path.join(claude, `${f}.consigliere.bak`)), false, `untouched ${f} leaves no .bak`);
  }
  assert.equal(fs.existsSync(path.join(claude, 'skills', 'grill-me')), false);
  assert.equal(fs.existsSync(path.join(claude, '.consigliere-backup')), false, 'nothing of yours was lost, so nothing is kept');
  assert.equal(fs.existsSync(path.join(claude, 'skills', 'review', 'SKILL.md.consigliere.bak')), false, 'and the upgraded file leaves no .bak either');
});

// the 2.16.0 content of a file, from the blob hash the legacy list records
function gitBlob(file) {
  try {
    const hash = execFileSync(process.execPath, ['--input-type=module', '-e', `import { LEGACY_2X_FILES as l } from ${JSON.stringify(new URL('../legacy-2x-files.mjs', import.meta.url).href)}; process.stdout.write(l[${JSON.stringify(file)}])`], { encoding: 'utf8' });
    return execFileSync('git', ['cat-file', 'blob', hash], { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return null; }
}

// From 2.1.339 on the state lists every path it placed, so a file a later version stops
// shipping is removed by name and no list from the past is needed.
test('removes a path the state lists and this version no longer ships, backing up an edited one', () => {
  const home = install();
  const claude = path.join(home, '.claude');
  write(path.join(claude, 'skills', 'old-skill', 'SKILL.md'), 'as installed\n');
  write(path.join(claude, 'skills', 'old-skill', 'extra.md'), 'edited by me\n');
  write(path.join(claude, 'agents', 'old-agent.md'), 'edited agent\n');
  write(path.join(claude, 'skills', 'unlisted', 'SKILL.md'), 'yours, never listed\n');
  const state = JSON.parse(read(statePathOf(home)));
  state.files['skills/old-skill/SKILL.md'] = blobHash('as installed\n');
  state.files['skills/old-skill/extra.md'] = blobHash('as installed\n');
  state.files['agents/old-agent.md'] = blobHash('as installed\n');
  state.files['../outside.txt'] = blobHash('x');
  write(path.join(home, 'outside.txt'), 'x');
  fs.writeFileSync(statePathOf(home), JSON.stringify(state));

  install(home);

  assert.equal(fs.existsSync(path.join(claude, 'skills', 'old-skill')), false, 'the emptied skill directory goes too');
  assert.equal(read(path.join(claude, '.consigliere-backup', 'skills', 'old-skill', 'extra.md')), 'edited by me\n');
  assert.equal(fs.existsSync(path.join(claude, '.consigliere-backup', 'skills', 'old-skill', 'SKILL.md')), false, 'an untouched file needs no backup');
  assert.equal(fs.existsSync(path.join(claude, 'agents', 'old-agent.md')), false);
  assert.equal(read(path.join(claude, 'agents', 'old-agent.md.consigliere.bak')), 'edited agent\n');
  assert.equal(read(path.join(claude, 'skills', 'unlisted', 'SKILL.md')), 'yours, never listed\n');
  assert.equal(read(path.join(home, 'outside.txt')), 'x', 'a path that leaves the config dir is never touched');
  assert.equal(JSON.parse(read(statePathOf(home))).files['skills/old-skill/SKILL.md'], undefined, 'and the record no longer lists it');
});

// The regression: install.mjs used to copy hooks with no backup at all, so a customized
// hook was destroyed on the next install while a customized rule was carefully preserved.
for (const [label, live, repoFile, file] of [
  ['hook', hookPath, (f) => path.join(REPO, 'hooks', f), HOOK_FILES[0]],
  ['agent', agentPath, (f) => path.join(REPO, 'agents', f), AGENT_FILES[0]],
  ['rule', rulePath, (f) => path.join(REPO, 'rules', f), DEFAULT_RULES[0]],
  ['skill file', skillPath, (f) => path.join(REPO, 'skills', 'consig-upgrade', f), 'SKILL.md'],
]) {
  test(`backs up a customized ${label} instead of overwriting it silently`, () => {
    const home = install();
    const target = live(home, file);
    fs.writeFileSync(target, 'my own version\n');

    install(home);

    assert.equal(read(`${target}.consigliere.bak`), 'my own version\n', 'the .bak must hold what the user wrote');
    assert.equal(read(target), read(repoFile(file)), 'the live file must be back to this repo bytes');
  });

  test(`backs up the ${label} edit the newest install replaced, not the oldest`, () => {
    const home = install();
    const target = live(home, file);
    fs.writeFileSync(target, 'first edit\n');
    install(home);
    fs.writeFileSync(target, 'second edit\n');

    install(home);

    assert.equal(read(`${target}.consigliere.bak`), 'second edit\n');
  });

  test(`writes no ${label} backup when nothing drifted`, () => {
    const home = install();

    install(home);

    assert.equal(fs.existsSync(`${live(home, file)}.consigliere.bak`), false);
  });
}
