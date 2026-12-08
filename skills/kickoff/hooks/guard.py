#!/usr/bin/env python3
"""PreToolUse hook (Bash) that enforces three rules from rules.md that markdown alone can't guarantee.

- `git commit` on the repo's default branch is denied.
- A `git push` that rewrites or deletes remote history (`--force`, `-f`, `--force-with-lease`, `--delete`, `-d`,
  `--mirror`, `--prune`, any unambiguous abbreviation of those, a `+` or `:` refspec, or `-c` config that mirrors or
  force-pushes) asks the user, wherever it sits, including inside `$(...)`. An allow rule such as `Bash(git push:*)`
  matches these too, so the hook is what stops them.

Every segment is judged and the strictest verdict wins: a deny later in the command beats an earlier ask. A push made
history-rewriting in a separate step (`git config remote.x.mirror true`, `git remote add --mirror=push`,
`--config-env`) is not caught.
- Migration, seed and schema-push commands are denied when the database host is remote, allowed when it is local
  (`localhost`, `127.0.0.1`, `::1` or a docker-compose service name) and left to the user (ask) when it can't be
  resolved. The reason names only the host, never the URL or a password.

The command is split into segments on `&&`, `||`, `;`, `|`, `&`, parentheses and newlines, after heredoc bodies are
removed. Each segment is judged by its command word only (after `KEY=val` prefixes and wrappers such as `npx`,
`timeout` or `dotenv`), so a grep pattern or a commit message that mentions a migration is not a migration. Tools run
through a package manager (`yarn prisma ...`), `bash -c` and `eval` strings are judged the same way; a `$(...)` or
backtick substitution that runs a migration asks the user. Best effort: a tripwire, not a sandbox.

Reads the hook JSON on stdin. Prints a decision on stdout or nothing (no decision). Always exits 0, so a bug here
never breaks the session; when unsure, it allows.

Usage (from ~/.claude/settings.json): python3 ~/.claude/hooks/famiglia/guard.py
"""
import re, sys

# Command word -> pattern its arguments must match to count as a migration, seed or schema push.
TOOLS = {
    "prisma": r"\b(migrate (dev|deploy|reset)|db (push|seed|execute))\b",
    "drizzle-kit": r"^(push|migrate)\b",
    "alembic": r"\b(upgrade|downgrade)\b",
    "rails": r"\bdb:(migrate|seed|setup|reset|rollback|drop|schema:load|prepare)\b",
    "rake": r"\bdb:(migrate|seed|setup|reset|rollback|drop|schema:load|prepare)\b",
    "knex": r"\b(migrate:(latest|up|down|rollback)|seed:run)\b",
    "sequelize": r"\bdb:(migrate|seed)",
    "typeorm": r"\b(migration:(run|revert)|schema:(sync|drop))\b",  # also typeorm-ts-node-*
    "manage.py": r"^(migrate|loaddata|flush)\b",
    "django-admin": r"^(migrate|loaddata|flush)\b",
    "supabase": r"^db (push|reset)\b",
}
SCRIPT_WORDS = ("migrat", "seed", "push", "reset", "drop", "flush")  # package.json script names that touch the DB

# Fast path: most Bash calls match nothing, so exit before the heavier imports. Built from the matcher's own keywords.
FAST = re.compile("|".join(map(re.escape, ("commit", *TOOLS, *SCRIPT_WORDS))))
RAW = sys.stdin.buffer.read().decode(errors="replace") if __name__ == "__main__" else ""
if __name__ == "__main__" and not FAST.search(RAW):
    sys.exit(0)

import json, os, shlex, subprocess
from pathlib import Path
from urllib.parse import urlsplit

SEPARATORS = ";&|()\n"
ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
HEREDOC = re.compile(r"(?<!<)<<-?\s*\\?(['\"]?)([A-Za-z_][\w.-]*)\1")
ARITH = re.compile(r"\$\(\(.*?\)\)")
SUBST = re.compile(r"\$\(([^()]*)\)|`([^`]*)`")
WRAPPERS = {"npx", "bunx", "env", "sudo", "python", "python3", "timeout", "time", "nohup", "dotenv"}
WRAPPER_PAIRS = {("bundle", "exec"), ("uv", "run"), ("poetry", "run")}
SHELLS = {"bash", "sh", "zsh"}
DOTENV = "dotenv -e"  # env key for a file named by `dotenv -e`; not a valid shell name, so it never collides
PACKAGE_MANAGERS = {"npm", "pnpm", "yarn", "bun"}
VALUE_OPTIONS = {"--filter", "-F", "-w", "--workspace", "-C", "--dir", "--prefix", "--cwd", "workspace"}
DB_KEYS = ("DATABASE_URL", "POSTGRES_URL", "DB_HOST")
LOCAL = {"localhost", "127.0.0.1", "::1"}
COMPOSE_FILES = ("compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml")
REASON_BRANCH = "Commit on a feature branch; rules.md: never on the default branch."
REASON_DB = "rules.md: migrations run against local Docker only."
REASON_PUSH = "This push rewrites or deletes remote history; the user decides each one."
PUSH_VALUE_OPTS = ("-o", "--push-option", "--repo", "--receive-pack", "--exec")  # these take the next argument
# `-c remote.x.mirror` with no value is true, and so is any value but false/no/off/0 or empty.
PUSH_CONFIG = re.compile(r"^remote\..+\.(mirror(=(?!(false|no|off|0+)?$).*)?$|push=[+:])", re.I)
PUSH_LONG = ("--force", "--force-with-lease", "--force-if-includes", "--delete", "--mirror", "--prune")
REASON_SUBST = f"A command substitution runs a migration; the guard can't tell where. {REASON_DB}"


def git(cwd, *args):
    r = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True, timeout=3)
    return r.stdout.strip() if r.returncode == 0 else ""


def decide(decision, reason):
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": decision,
                                             "permissionDecisionReason": reason}}))


def resolve(base, path):
    return (Path(base) / os.path.expanduser(path)).resolve() if base else None


def strip_heredocs(command):
    """The command without heredoc bodies: their lines are text, not commands."""
    out, pending = [], []
    for line in command.split("\n"):
        if pending:
            if line.strip() == pending[0]:
                pending.pop(0)
            continue
        line = ARITH.sub("", line)  # `$((1<<2))` is a shift, not a heredoc
        pending = [m.group(2) for m in HEREDOC.finditer(line)]
        out.append(line)
    return "\n".join(out)


def segments(command):
    """Word lists of the simple commands in `command`, quotes respected."""
    text = strip_heredocs(command.replace("\\\n", " "))
    lex = shlex.shlex(text, posix=True, punctuation_chars=SEPARATORS)
    lex.whitespace, lex.whitespace_split, lex.commenters = " \t\r", True, ""
    try:
        words = list(lex)
    except ValueError:  # unbalanced quotes: fall back to a plain split
        words = re.sub(r"[;&|()\n]+", " ; ", text).split()
    segment = []
    for w in words:
        if w and all(c in SEPARATORS for c in w):
            yield segment
            segment = []
        else:
            segment.append(w)
    yield segment


def command_words(words, env):
    """`words` from the command word on; leading `KEY=val` go into `env`, wrappers and their flags are dropped."""
    i, wrapped = 0, False
    while i < len(words):
        w = words[i]
        if ASSIGN.match(w):
            k, v = w.split("=", 1)
            env[k] = v
        elif tuple(words[i:i + 2]) in WRAPPER_PAIRS:
            i, wrapped = i + 1, True
        elif w in WRAPPERS:
            wrapped = w
        elif wrapped == "timeout" and not w.startswith("-"):
            wrapped = True  # the duration
        elif wrapped == "dotenv" and w == "-e" and i + 1 < len(words):
            i += 1
            if words[i] not in (".env", ".env.local"):
                env[DOTENV] = words[i]
        elif not (wrapped and w.startswith("-")):
            break
        i += 1
    return words[i:]


def git_target(cwd, words):
    """(directory, subcommand) of a git command, or (None, None) for an unusual layout."""
    i = 1
    while i < len(words) and words[i].startswith("-"):
        if words[i] == "-C" and i + 1 < len(words):
            cwd, i = resolve(cwd, words[i + 1]), i + 2
        elif words[i] == "-c":
            i += 2
        elif words[i].startswith(("--git-dir", "--work-tree")):
            return None, None
        else:
            i += 1
    return cwd, words[i] if i < len(words) else None


def on_default_branch(cwd):
    if not cwd or not Path(cwd).is_dir():
        return False
    branch = git(cwd, "symbolic-ref", "--short", "HEAD")
    if not branch or not git(cwd, "rev-parse", "--verify", "-q", "HEAD"):
        return False  # detached HEAD or the repo's first commit
    default = git(cwd, "symbolic-ref", "--short", "refs/remotes/origin/HEAD").removeprefix("origin/")
    return branch == default or not default and branch in ("main", "master")


def switches_branch(cwd, args):
    """Whether `git checkout`/`git switch` with `args` changes the branch (not `checkout -- <file>`)."""
    if {"-b", "-B", "-c", "-C", "--orphan"} & set(args):
        return True
    if "--" in args:
        return False
    return any(a == "-" or not a.startswith("-") and not (cwd and (Path(cwd) / a).exists()) for a in args)


def script_index(words):
    """(index of the script or tool a package-manager command runs, whether `run`/`exec`/`dlx` named it)."""
    ran, i = False, 1
    while i < len(words):
        w = words[i]
        if w in VALUE_OPTIONS:
            i += 2
            continue
        if w in ("run", "run-script", "exec", "dlx"):
            ran = True
        elif not w.startswith("-"):
            break
        i += 1
    return i, ran


def tool_key(word):
    name = Path(word).name
    name = "typeorm" if name.startswith("typeorm") else name.removesuffix("-cli")
    return name if name in TOOLS else None


def tool_words(words):
    """For `yarn prisma ...` or `pnpm dlx drizzle-kit ...`, the words from the tool on; else `words`."""
    if Path(words[0]).name in PACKAGE_MANAGERS:
        i, _ = script_index(words)
        if i < len(words) and tool_key(words[i]):
            return words[i:]
    return words


def is_migration(words):
    name = Path(words[0]).name
    if name in PACKAGE_MANAGERS:
        i, ran = script_index(words)
        script = words[i] if i < len(words) and (ran or name != "npm") else ""
        return any(k in script for k in SCRIPT_WORDS)
    pattern = TOOLS.get(tool_key(words[0]) or "")
    return bool(pattern and re.search(pattern, " ".join(words[1:])))


def substitution_verdict(segment, cwd):
    """An ask when a `$(...)` or backtick substitution in `segment` runs a migration or a history-rewriting push."""
    for m in SUBST.finditer(" ".join(segment)):
        for inner in segments(m.group(1) or m.group(2) or ""):
            words = command_words(inner, {})
            if not words:
                continue
            words = tool_words(words)
            if is_migration(words):
                return "ask", REASON_SUBST
            if Path(words[0]).name == "git" and push_rewrites(words, git_target(cwd, words)[1]):
                return "ask", REASON_PUSH
    return None


def env_value(cwd):
    for name in (".env.local", ".env"):
        try:
            lines = (Path(cwd) / name).read_text(errors="replace").splitlines()
        except OSError:
            continue
        found = {}
        for line in lines:
            m = re.match(r"\s*(?:export\s+)?([A-Z_]+)\s*=\s*(.*)", line)
            if m and m.group(1) in DB_KEYS and m.group(1) not in found:
                found[m.group(1)] = m.group(2).split(" #")[0].strip().strip("'\"")
        for key in DB_KEYS:
            if key in found:
                return key, found[key]
    return None, None


def host_of(key, value):
    """(host, is_local_file). Host is None when it can't be resolved."""
    if not value or "${" in value or value.startswith("$"):
        return None, False
    if key == "DB_HOST":
        return value, False
    parts = urlsplit(value)
    if parts.scheme in ("file", "sqlite"):
        return "local file", True
    try:
        return parts.hostname, False
    except ValueError:
        return None, False


def compose_services(cwd):
    names, d = set(), Path(cwd)
    for d in [d, *d.parents]:
        for f in COMPOSE_FILES:
            try:
                lines = (d / f).read_text(errors="replace").splitlines()
            except OSError:
                continue
            inside, indent = False, None
            for line in lines:
                if not line.strip() or line.lstrip().startswith("#"):
                    continue
                n = len(line) - len(line.lstrip())
                if n == 0:
                    inside = line.startswith("services:")
                elif inside:
                    indent = indent or n
                    if n == indent:
                        names.add(line.strip().split(":")[0].strip("'\""))
        if (d / ".git").exists():
            break
    return names


def check_db(cwd, words, env):
    """(decision, reason) for a migration command, or None to allow it."""
    if Path(words[0]).name == "supabase":
        if "--local" in words:
            return None
        url = next((w.split("=", 1)[1] for w in words if w.startswith("--db-url=")), None)
        if url is None and "--db-url" in words and words.index("--db-url") + 1 < len(words):
            url = words[words.index("--db-url") + 1]
        if url is None:
            return "deny", f"Target is the linked Supabase project, not local Docker. {REASON_DB}"
        key, value = "DATABASE_URL", url
    else:
        key = next((k for k in DB_KEYS if k in env), None)
        value = env.get(key)
        if key is None:
            key = next((k for k in DB_KEYS if os.environ.get(k)), None)
            value = os.environ.get(key) if key else None
        if key is None and DOTENV in env:
            return "ask", f"Database settings come from {env[DOTENV]}, which the guard doesn't read. {REASON_DB}"
        if key is None and cwd:
            key, value = env_value(cwd)
    host, local_file = host_of(key, value)
    if local_file or host and (host.lower() in LOCAL or cwd and host in compose_services(cwd)):
        return None
    if not host:
        return "ask", f"Could not resolve the database host ({key or 'no DATABASE_URL'}). {REASON_DB}"
    return "deny", f"Database host '{host}' is not local Docker. {REASON_DB} Ask the user."


def rewrites_remote(args):
    """True when `git push` args force, delete, mirror or prune, including abbreviated long options and +/: refspecs."""
    skip = False
    for arg in args:
        if skip or arg == "--":
            skip = False
            continue
        name = arg.split("=", 1)[0]
        if name in PUSH_VALUE_OPTS and "=" not in arg:
            skip = True  # its value is the next argument
        elif name.startswith("--"):
            if len(name) > 2 and any(opt.startswith(name) for opt in PUSH_LONG):  # git accepts unique prefixes
                return True
        elif arg.startswith("-"):
            flags, has_o, value = arg[1:].partition("o")  # `-o` takes the rest of the cluster as its value
            if set(flags) & {"f", "d"}:
                return True
            skip = bool(has_o and not value)
        elif arg.startswith(("+", ":")):
            return True
    return False


def push_rewrites(words, sub):
    """True for a `git push` that rewrites remote history through its arguments or `-c` config."""
    if sub != "push":
        return False
    i = words.index("push")
    config = [words[j + 1] for j in range(1, i - 1) if words[j] == "-c"]
    return any(PUSH_CONFIG.match(c) for c in config) or rewrites_remote(words[i + 1:])


def judge(command, cwd, exported, depth=0):
    """The strictest verdict over all segments of `command`: the first deny, else the first ask, else None."""
    switched, ask = False, None
    for segment in segments(command):
        ask = ask or substitution_verdict(segment, cwd)
        env = dict(exported)  # inline `KEY=val` applies to its own segment only
        words = command_words(segment, env)
        if not words:
            continue
        words = tool_words(words)
        name = Path(words[0]).name
        verdict = None
        if name == "export":
            command_words(words[1:], exported)
        elif name == "cd":
            target = words[1] if len(words) > 1 else "~"
            cwd = None if target == "-" else resolve(cwd, target)
        elif name in SHELLS and "-c" in words[:-1] or name == "eval":
            inner = words[words.index("-c") + 1] if name in SHELLS else " ".join(words[1:])
            verdict = depth < 2 and judge(inner, cwd, env, depth + 1)
        elif name == "git":
            where, sub = git_target(cwd, words)
            if sub in ("checkout", "switch"):
                switched = switched or switches_branch(where, words[words.index(sub) + 1:])
            elif sub == "commit" and not switched and on_default_branch(where):
                verdict = "deny", REASON_BRANCH
            elif push_rewrites(words, sub):
                verdict = "ask", REASON_PUSH
        elif is_migration(words):
            verdict = check_db(cwd, words, env)
        if verdict and verdict[0] == "deny":
            return verdict
        ask = ask or verdict or None
    return ask


def main():
    data = json.loads(RAW)
    command = (data.get("tool_input") or {}).get("command") or ""
    verdict = judge(command, resolve(data.get("cwd") or os.getcwd(), "."), {})
    if verdict:
        decide(*verdict)


if __name__ == "__main__":
    try:
        main()
    except Exception:  # never break the session; no output means no decision
        pass
    sys.exit(0)
