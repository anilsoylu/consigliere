// Where Claude Code keeps its config. Honoring CLAUDE_CONFIG_DIR in only some places is
// worse than ignoring it everywhere: the installer writes where the harness never looks
// while the doctor, reading the same wrong path, reports a healthy install.
//
// It lives in hooks/ rather than beside manifest.mjs because the hooks are copied into
// <config>/hooks with no manifest next to them; manifest.mjs imports it back, so the rule
// has one definition instead of one per caller.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export function cfgDir() {
  const configured = process.env.CLAUDE_CONFIG_DIR;
  if (!configured || configured.trim() === '') return path.join(os.homedir(), '.claude');
  return configured.startsWith('~')
    ? path.resolve(os.homedir(), configured.replace(/^~[/\\]?/, ''))
    : path.resolve(configured);
}

// Shared by the edit-budget and flow gates, which are installed beside this file and have no
// other common module. `git` returns '' on any failure so callers fail open: no git, not a
// repo, no commits yet.
export function git(dir, ...args) {
  try {
    return execFileSync('git', ['-C', dir, ...args],
      { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return ''; }
}

// A symlink out of a temp root must not carry a write with it, and a path that does not exist
// yet resolves through its nearest existing parent.
export function canon(p) {
  let head = path.resolve(p);
  const tail = [];
  for (;;) {
    try { return path.join(fs.realpathSync(head), ...tail); } catch { /* not created yet */ }
    const up = path.dirname(head);
    if (up === head) return path.resolve(p);
    tail.unshift(path.basename(head));
    head = up;
  }
}

// Per-user directory for the hooks' marker and state files: a shared /tmp lets another local
// user pre-create a predictable name. Returns null (callers fail open) when the directory is
// not ours or others can write to it. Windows has no uid and no mode bits to check.
export function stateDir() {
  try {
    const { uid, username } = os.userInfo();
    const dir = path.join(os.tmpdir(), `consigliere-${uid >= 0 ? uid : username}`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dir);
    if (!st.isDirectory()) return null;
    if (uid >= 0 && (st.uid !== uid || (st.mode & 0o022))) return null;
    return dir;
  } catch { return null; }
}

const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|rb|php|java|kt|swift|c|h|cpp|hpp|cc|vue|svelte|astro|css|scss|sass|less|html|sql|sh|json|ya?ml|toml)$/;

// Code or config by extension; the commit gate asks the same question as the edit budget.
export const isCode = (name) => CODE.test(name.replace(/\\/g, '/').toLowerCase());

// Code or config the root's edit budget applies to. Prose, plans, scratch space and Claude's
// own config are exempt before anything is counted.
export function isBudgeted(raw) {
  const norm = (p) => p.replace(/\\/g, '/').toLowerCase();
  const file = norm(canon(raw));
  if (/\.(md|mdx|txt)$/.test(file) || /\/plans\//.test(file) || /\/\.claude\//.test(file)) return false;
  // The trailing separator is deliberate: a bare prefix would also exempt /tmpfoo/x.ts.
  const exempt = [os.tmpdir(), '/tmp', cfgDir()].map((p) => `${norm(canon(p)).replace(/\/$/, '')}/`);
  return !exempt.some((p) => file.startsWith(p)) && isCode(file);
}
