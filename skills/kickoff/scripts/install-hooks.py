#!/usr/bin/env python3
"""Install the kickoff Claude Code hooks.

Copies hooks/guard.py and hooks/stop-check.py to ~/.claude/hooks/famiglia/, then adds their handlers to
~/.claude/settings.json: guard.py on PreToolUse (Bash), stop-check.py on Stop (observe mode). Idempotent: a handler
whose command already runs that file (with any flags, such as --enforce) is left as it is. Never removes or reorders
existing keys or hooks, and writes settings.json.bak before changing settings.json. Exits 1 without writing when
settings.json is not valid JSON.

Usage: python3 install-hooks.py [--dry-run]   # --dry-run prints the plan and the settings diff, writes nothing
"""
import difflib, json, shlex, shutil, sys
from pathlib import Path

SRC = Path(__file__).resolve().parent.parent / "hooks"
CLAUDE = Path.home() / ".claude"
DEST = CLAUDE / "hooks" / "famiglia"
SETTINGS = CLAUDE / "settings.json"
HANDLERS = (("PreToolUse", "Bash", "guard.py"), ("Stop", None, "stop-check.py"))


def main():
    dry = "--dry-run" in sys.argv
    text = SETTINGS.read_text() if SETTINGS.exists() else ""
    try:
        settings = json.loads(text) if text.strip() else {}
        if not isinstance(settings, dict):
            raise ValueError("top level is not an object")
    except ValueError as e:
        print(f"error: {SETTINGS} is not valid JSON ({e}); fix it by hand, nothing was written")
        return 1

    plan = []
    for name in ("guard.py", "stop-check.py"):
        src, dst = SRC / name, DEST / name
        if not dst.exists():
            plan.append(("copy", src, dst, "install"))
        elif dst.read_bytes() != src.read_bytes():
            plan.append(("copy", src, dst, "update"))

    hooks = settings.setdefault("hooks", {})
    for event, matcher, name in HANDLERS:
        groups = hooks.setdefault(event, [])
        if any(f"hooks/famiglia/{name}" in h.get("command", "") for g in groups for h in g.get("hooks", [])):
            continue
        group = {"matcher": matcher} if matcher else {}
        group["hooks"] = [{"type": "command", "command": f"python3 {shlex.quote(str(DEST / name))}", "timeout": 10}]
        groups.append(group)
        plan.append(("hook", event, name))
    new_text = json.dumps(settings, indent=2, ensure_ascii=False) + "\n"
    settings_changed = any(p[0] == "hook" for p in plan)

    if not plan:
        print("Nothing to do: hooks are installed and up to date.")
        return 0
    for p in plan:
        print(f"{p[3]} {p[2]}" if p[0] == "copy" else f"add {p[1]} handler: python3 {DEST / p[2]}")
    if settings_changed and dry:
        sys.stdout.writelines(difflib.unified_diff(text.splitlines(True), new_text.splitlines(True),
                                                   str(SETTINGS), f"{SETTINGS} (new)"))
    if dry:
        print("dry run: nothing written")
        return 0

    DEST.mkdir(parents=True, exist_ok=True)
    for p in plan:
        if p[0] == "copy":
            shutil.copyfile(p[1], p[2])
    if settings_changed:
        if SETTINGS.exists():
            shutil.copyfile(SETTINGS, SETTINGS.with_name("settings.json.bak"))
        SETTINGS.write_text(new_text)
    print("done" + (f"; backup at {SETTINGS.with_name('settings.json.bak')}" if settings_changed and text else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
