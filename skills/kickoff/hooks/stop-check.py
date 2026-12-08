#!/usr/bin/env python3
"""Stop hook that notices unfinished work: a feature branch with uncommitted tracked changes or unpushed commits.

Observe mode (default) appends one JSON line per finding to ~/.claude/hooks/famiglia/stop-observe.jsonl and lets the
stop happen. With --enforce it blocks the stop once and asks to finish with /dev-flow or say what remains. Local git
only, no network. Always exits 0, so a bug here never breaks the session.

It also reads the session's context size from the transcript. Past CONTEXT_WARN tokens it shows the user one line,
once per CONTEXT_STEP: /clear when the work is finished, /compact when it is not.

Usage (from ~/.claude/settings.json): python3 ~/.claude/hooks/famiglia/stop-check.py [--enforce]
       python3 stop-check.py --report   # counts by reason from the observe log
"""
import json, os, subprocess, sys, time
from collections import Counter
from pathlib import Path

LOG = Path.home() / ".claude" / "hooks" / "famiglia" / "stop-observe.jsonl"
CONTEXT_STATE = LOG.with_name("context-warned.json")
CONTEXT_WARN, CONTEXT_STEP, TAIL_BYTES = 150_000, 50_000, 4 << 20


def git(cwd, *args):
    r = subprocess.run(["git", "-C", cwd, *args], capture_output=True, text=True, timeout=3)
    return r.stdout.strip() if r.returncode == 0 else ""


def unfinished(cwd):
    """(repo, branch, reason keys, reason text), or None when there is nothing to flag."""
    root = git(cwd, "rev-parse", "--show-toplevel")
    branch = root and git(root, "symbolic-ref", "--short", "HEAD")
    if not branch:
        return None
    default = git(root, "symbolic-ref", "--short", "refs/remotes/origin/HEAD").removeprefix("origin/")
    if branch == default or not default and branch in ("main", "master"):
        return None
    keys, text = [], []
    if git(root, "-c", "core.fsmonitor=false", "status", "--porcelain", "--untracked-files=no"):
        keys.append("uncommitted")
        text.append("uncommitted changes")
    if git(root, "rev-parse", "--abbrev-ref", "@{upstream}"):
        ahead = git(root, "rev-list", "--count", "@{upstream}..HEAD")
        if ahead not in ("", "0"):
            keys.append("unpushed")
            text.append(f"{ahead} unpushed commit(s)")
    elif not git(root, "config", f"branch.{branch}.merge"):  # an upstream that is gone was merged and deleted
        base = next((b for b in (f"origin/{default}", default, "origin/main", "origin/master", "main", "master")
                     if b and git(root, "rev-parse", "--verify", "-q", b)), None)
        ahead = base and git(root, "rev-list", "--count", f"{base}..HEAD")
        if ahead not in (None, "", "0"):
            keys.append("no-upstream")
            text.append(f"{ahead} commit(s) on a branch with no upstream")
    return (Path(root).name, branch, keys, "; ".join(text)) if keys else None


def context_tokens(transcript):
    """Input tokens of the last assistant message in the transcript (its whole context), or 0."""
    with open(transcript, "rb") as f:
        f.seek(0, 2)
        f.seek(max(0, f.tell() - TAIL_BYTES))
        lines = f.read().decode(errors="replace").splitlines()
    for line in reversed(lines):
        if '"usage"' not in line:
            continue
        try:
            u = json.loads(line)["message"]["usage"]
        except (ValueError, KeyError, TypeError):
            continue
        if not isinstance(u, dict):
            continue
        total = sum(u.get(k) or 0 for k in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))
        if total:  # synthetic and API-error messages carry all-zero usage
            return total
    return 0


def open_work(cwd):
    """True when the repo has uncommitted or untracked changes, on any branch."""
    root = git(cwd, "rev-parse", "--show-toplevel")
    return bool(root and git(root, "-c", "core.fsmonitor=false", "status", "--porcelain"))


def context_hint(data, has_open_work):
    """A one-line /clear or /compact suggestion the first time the context passes each step, else None."""
    transcript, session = data.get("transcript_path"), data.get("session_id", "?")
    tokens = context_tokens(transcript) if transcript else 0
    step = tokens // CONTEXT_STEP if tokens >= CONTEXT_WARN else 0
    try:
        warned = json.loads(CONTEXT_STATE.read_text())
    except (OSError, ValueError):
        warned = {}
    last = warned.pop(session, 0)  # re-inserted below, so the trim keeps the most recent sessions
    if step and step <= last:
        warned[session] = last
        return None
    if step:
        warned[session] = step  # below the threshold (after /compact) the entry stays dropped, so warnings restart
    if step or last:
        CONTEXT_STATE.parent.mkdir(parents=True, exist_ok=True)
        tmp = CONTEXT_STATE.with_suffix(f".{os.getpid()}.tmp")
        tmp.write_text(json.dumps(dict(list(warned.items())[-200:])))
        os.replace(tmp, CONTEXT_STATE)
    if not step:
        return None
    k = f"{tokens // 1000}k"
    if has_open_work():  # git status only runs when a hint will show
        return f"Context is {k} tokens and work is unfinished: /compact keeps the thread and cuts every message's cost."
    return f"Context is {k} tokens: /clear before an unrelated task. Every message resends the whole context."


def report():
    try:
        lines = [line for line in LOG.read_text(errors="replace").splitlines() if line.strip()]
    except OSError:
        print(f"No observe log yet: {LOG}")
        return
    rows = []
    for line in lines:
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict):
            rows.append(row)
    print(f"stops flagged: {len(rows)} ({LOG})")
    if len(rows) < len(lines):
        print(f"skipped {len(lines) - len(rows)} unreadable line(s)")
    for title, counts in (("by reason", Counter(k for r in rows for k in r.get("reason", "").split("+"))),
                          ("by repo", Counter(r.get("repo", "?") for r in rows))):
        print(f"{title}:")
        for name, n in counts.most_common():
            print(f"  {n:5}  {name}")


def main():
    if "--report" in sys.argv:
        return report()
    data = json.loads(sys.stdin.read())
    if data.get("stop_hook_active") or not data.get("cwd"):
        return
    found = unfinished(data["cwd"])
    out = {}
    try:
        hint = context_hint(data, lambda: bool(found) or open_work(data["cwd"]))
    except Exception:
        hint = None
    if hint:
        out["systemMessage"] = hint
    if found:
        repo, branch, keys, text = found
        enforce = "--enforce" in sys.argv
        LOG.parent.mkdir(parents=True, exist_ok=True)
        with LOG.open("a") as f:
            f.write(json.dumps({"ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "repo": repo, "branch": branch,
                                "reason": "+".join(keys), "mode": "enforce" if enforce else "observe"}) + "\n")
        if enforce:
            out.update(decision="block", reason=f"Unfinished work on {branch}: {text}. If this unit of work is done, "
                                                "run /dev-flow; otherwise say what remains.")
    if out:
        print(json.dumps(out))


if __name__ == "__main__":
    try:
        main()
    except Exception:  # never break the session; no output lets the stop happen
        pass
    sys.exit(0)
