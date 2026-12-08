// The uninstaller deletes files and rewrites settings.json in a HOME it does not own.
// Two promises make that safe and neither had a test: anything you edited survives, and
// hooks that are not consigliere's are never touched.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { HOOK_FILES, OBSOLETE_HOOK_FILES, AGENT_FILES, DEFAULT_RULES, RELEASE_PERMISSIONS, hookCommand, skillFiles } from '../manifest.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const INSTALL = path.join(REPO, 'install.mjs');
const UNINSTALL = path.join(REPO, 'uninstall.mjs');
const temps = [];

test.after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

// CLAUDE_CONFIG_DIR is blanked, not inherited: both scripts honor it now, so a machine
// that sets it would have the uninstaller deleting the author's real install.
function run(script, home, flags = []) {
  execFileSync(process.execPath, [script, ...flags], {
    env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: '' },
    stdio: 'pipe',
  });
}

// a real install, so the fixture is whatever the installer actually writes today
function installed(flags = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'consigliere-uninstall-'));
  temps.push(home);
  run(INSTALL, home, flags);
  return home;
}

const hookPath = (home, f) => path.join(home, '.claude', 'hooks', f);
const agentPath = (home, f) => path.join(home, '.claude', 'agents', f);
const rulePath = (home, f) => path.join(home, '.claude', 'rules', f);
const skillPath = (home, f) => path.join(home, '.claude', 'skills', 'consig-upgrade', f);
const famigliaPath = (home, f) => path.join(home, '.claude', 'hooks', 'famiglia', f);
const settingsPath = (home) => path.join(home, '.claude', 'settings.json');
const readSettings = (home) => JSON.parse(fs.readFileSync(settingsPath(home), 'utf8'));

test('removes the files it placed, and running it twice is not an error', () => {
  const home = installed();

  run(UNINSTALL, home);
  run(UNINSTALL, home);

  for (const f of HOOK_FILES) assert.equal(fs.existsSync(hookPath(home, f)), false, `${f} should be gone`);
  for (const f of AGENT_FILES) assert.equal(fs.existsSync(agentPath(home, f)), false, `agents/${f} should be gone`);
  for (const f of DEFAULT_RULES) assert.equal(fs.existsSync(rulePath(home, f)), false, `${f} should be gone`);
  for (const skill of Object.keys(skillFiles(REPO))) assert.equal(fs.existsSync(path.join(home, '.claude', 'skills', skill)), false, `${skill} should be gone`);
  assert.equal(fs.existsSync(path.join(home, '.claude', 'hooks', 'famiglia')), false, 'the famiglia hook directory goes with its files');
});

// What the state file lists is what gets removed, including a file a later version no
// longer ships — the repo has no copy of it to compare against.
test('removes a file the state lists that this clone no longer ships', () => {
  const home = installed();
  const gone = path.join(home, '.claude', 'skills', 'old-skill', 'SKILL.md');
  fs.mkdirSync(path.dirname(gone), { recursive: true });
  fs.writeFileSync(gone, 'as installed\n');
  const statePath = path.join(home, '.claude', '.consigliere-state.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  state.files['skills/old-skill/SKILL.md'] = crypto.createHash('sha1').update('blob 13\0as installed\n').digest('hex');
  fs.writeFileSync(statePath, JSON.stringify(state));

  run(UNINSTALL, home);

  assert.equal(fs.existsSync(path.dirname(gone)), false);
});

// Uninstalling from a HOME that was never upgraded has to clear the old names too, or
// the leftover looks like consigliere is still partly installed.
test('sweeps a hook shipped by an earlier version', () => {
  const home = installed();
  const stale = hookPath(home, OBSOLETE_HOOK_FILES[0]);
  fs.writeFileSync(stale, 'old release\n');

  run(UNINSTALL, home);

  assert.equal(fs.existsSync(stale), false);
});

// rmdir on the skill root alone leaves rules/, agents/, assets/ and evals/ behind as
// empty directories, which reads as "still installed" to anyone looking.
test('prunes a skill directory down to nothing, subdirectories included', () => {
  const home = installed();
  const skill = path.join(home, '.claude', 'skills', 'dev-flow');
  assert.ok(fs.existsSync(skill), 'fixture must have the skill installed');

  run(UNINSTALL, home);

  assert.equal(fs.existsSync(skill), false, 'no empty directory tree should be left');
});

// A file you edited is yours. The installer backs drift up; the uninstaller must not
// then delete the thing that backup was protecting.
for (const [label, live, file] of [
  ['hook', hookPath, HOOK_FILES[0]],
  ['agent', agentPath, AGENT_FILES[0]],
  ['rule', rulePath, DEFAULT_RULES[0]],
  ['skill file', skillPath, 'SKILL.md'],
  ['famiglia hook', famigliaPath, 'guard.py'],
]) {
  test(`keeps a ${label} you customized instead of deleting it`, () => {
    const home = installed();
    const target = live(home, file);
    fs.writeFileSync(target, 'my own version\n');

    run(UNINSTALL, home);

    assert.equal(fs.readFileSync(target, 'utf8'), 'my own version\n');
  });
}

test('strips only its own hook entries and leaves an unrelated hook in the same block', () => {
  const home = installed();
  const settings = readSettings(home);
  // a third-party hook sharing consigliere's PreToolUse/Bash block, plus an event
  // consigliere owns outright — the first must survive, the second must vanish entirely
  const mine = settings.hooks.PreToolUse.find((b) => b.matcher === 'Bash');
  mine.hooks.push({ type: 'command', command: 'node /somewhere/else/my-own-hook.mjs' });
  fs.writeFileSync(settingsPath(home), JSON.stringify(settings, null, 2));

  run(UNINSTALL, home);

  const after = readSettings(home);
  const commands = JSON.stringify(after.hooks ?? {});
  assert.match(commands, /my-own-hook\.mjs/, 'an unrelated hook must survive');
  for (const f of HOOK_FILES) assert.equal(commands.includes(f), false, `${f} should no longer be registered`);
  assert.equal('UserPromptSubmit' in (after.hooks ?? {}), false, 'an event left empty must be dropped, not kept as []');
  assert.equal('Stop' in (after.hooks ?? {}), false, 'famiglia\'s stop hook entry goes too');
  assert.equal(commands.includes('famiglia'), false, 'and so does its guard');
  assert.equal(after.hooks.PreToolUse.length, 1, 'blocks left empty must be dropped too');
});

// The rules are yours once written, and the uninstaller opens settings.json anyway to
// strip its hook entries.
test('leaves the release permissions it installed behind in settings.json', () => {
  const home = installed(['--with-release-permissions']);

  run(UNINSTALL, home);

  const allow = readSettings(home).permissions?.allow ?? [];
  for (const rule of RELEASE_PERMISSIONS) assert.ok(allow.includes(rule), `${rule} should survive the uninstall`);
});

test('leaves an invalid settings.json byte-identical and still exits clean', () => {
  const home = installed();
  const broken = 'sk-ant-SECRET123 not json';
  fs.writeFileSync(settingsPath(home), broken);

  run(UNINSTALL, home);

  assert.equal(fs.readFileSync(settingsPath(home), 'utf8'), broken);
});

// The destructive half of the same bug: an uninstaller reading ~/.claude while the files
// live elsewhere reports success and removes nothing.
test('uninstalls from CLAUDE_CONFIG_DIR', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'consigliere-uninstall-'));
  const configured = fs.mkdtempSync(path.join(os.tmpdir(), 'consigliere-config-'));
  temps.push(home, configured);
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: configured };
  execFileSync(process.execPath, [INSTALL], { env, stdio: 'pipe' });
  assert.ok(fs.existsSync(path.join(configured, 'hooks', HOOK_FILES[0])), 'fixture must be installed there');

  execFileSync(process.execPath, [UNINSTALL], { env, stdio: 'pipe' });

  for (const f of HOOK_FILES) assert.equal(fs.existsSync(path.join(configured, 'hooks', f)), false, `${f} should be gone`);
});

test('installs cleanly again after an uninstall', () => {
  const home = installed();
  run(UNINSTALL, home);

  run(INSTALL, home);

  const registered = readSettings(home).hooks.UserPromptSubmit
    .some((b) => !b.matcher && b.hooks.some((h) => h.command === hookCommand(path.join(home, '.claude', 'hooks'), 'flow-gate.mjs')));
  assert.ok(registered, 'flow-gate.mjs should be registered again');
  assert.equal(readSettings(home).hooks.Stop.length, 1, 'and the stop hook once');
  assert.ok(fs.existsSync(hookPath(home, HOOK_FILES[0])));
});
