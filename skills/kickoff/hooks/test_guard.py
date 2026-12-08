#!/usr/bin/env python3
"""Fixture tests for guard.py and stop-check.py. Stdlib only, no network, temp repos only.

Usage: python3 test_guard.py [hooks_dir]   # hooks_dir defaults to this file's folder
"""
import json, os, subprocess, sys, tempfile, time
from pathlib import Path

HOOKS = Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).parent).resolve()
ENV = {k: v for k, v in os.environ.items() if k not in ("DATABASE_URL", "POSTGRES_URL", "DB_HOST")}
ENV.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t",
           GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t")
REMOTE = "remote"
GUARD_CASES = [  # (name, command, fixture dir, expected decision or None)
    ("push", "git push -u origin feat/x", "feature", None),
    ("force flag at the end", "git push origin feat/x --force", "feature", "ask"),
    ("force with lease", "git push --force-with-lease=feat/x origin feat/x", "feature", "ask"),
    ("short flag cluster", "git push -uf origin feat/x", "feature", "ask"),
    ("plus refspec", "git push origin +feat/x", "feature", "ask"),
    ("delete by colon refspec", "git push origin :feat/x", "feature", "ask"),
    ("delete flag", "cd . && git push origin --delete feat/x", "feature", "ask"),
    ("push option value is not a flag", "git push -o ci.skip origin feat/x", "feature", None),
    ("force push in a commit message", 'git commit -m "never git push --force"', "feature", None),
    # Review findings on PR #15.
    ("deny after a push ask still denies", "git push -f origin x; npx prisma migrate deploy", REMOTE, "deny"),
    ("commit on master after a push ask", "git push -f origin x && git commit -m x", "master", "deny"),
    ("abbreviated --delete", "git push --del origin x", "feature", "ask"),
    ("abbreviated --force-with-lease", "git push --force-w origin x", "feature", "ask"),
    ("abbreviated --mirror", "git push --mirr origin", "feature", "ask"),
    ("push inside $()", 'echo "$(git push -f origin x)"', "feature", "ask"),
    ("push inside backticks", "echo `git push -f origin x`", "feature", "ask"),
    ("mirror through -c config", "git -c remote.origin.mirror=true push origin", "feature", "ask"),
    ("forced refspec through -c config", "git -c 'remote.origin.push=+refs/heads/*:refs/heads/*' push origin",
     "feature", "ask"),
    ("-o value attached is not a flag", "git push -omerge_request.description=x origin feat/x", "feature", None),
    ("--follow-tags is not --force", "git push --follow-tags origin feat/x", "feature", None),
    ("bare -c mirror is true", "git -c remote.origin.mirror push origin", "feature", "ask"),
    ("numeric -c mirror is true", "git -c remote.origin.mirror=2 push origin", "feature", "ask"),
    ("-c mirror=false is a plain push", "git -c remote.origin.mirror=false push origin", "feature", None),
    ("commit on master", "git commit -m x", "master", "deny"),
    ("commit on a feature branch", "git commit -m x", "feature", None),
    ("remote host", "npx prisma migrate deploy", REMOTE, "deny"),
    ("local host", "npx prisma migrate deploy", "local", None),
    ("compose service host", "npx prisma migrate deploy", "compose", None),
    ("supabase linked project", "supabase db push", "local", "deny"),
    ("unrelated command", "ls -la", REMOTE, None),
    ("heredoc body is text", "cat <<EOF\nprisma migrate deploy\nEOF", REMOTE, None),
    ("export carries forward", "export DATABASE_URL=postgres://localhost/x && npx prisma migrate deploy", REMOTE, None),
    # Review findings on PR #11.
    ("checkout -b then commit", "git checkout -b feat/x && git commit -m x", "master", None),
    ("unresolvable host asks", "python manage.py migrate", "unresolved", "ask"),
    ("grep pattern", 'grep -rn "prisma migrate deploy" .', REMOTE, None),
    ("commit body", 'git commit -m "run prisma migrate deploy after merge"', REMOTE, None),
    ("PR body", 'gh pr create --body "drops a column; run prisma db push after"', REMOTE, None),
    ("manage.py flush", "python manage.py flush --no-input", REMOTE, "deny"),
    ("manage.py loaddata", "python manage.py loaddata fixtures.json", REMOTE, "deny"),
    ("after a heredoc", "cat <<'EOF' > notes.txt\nhello\nEOF\nnpx prisma migrate deploy", REMOTE, "deny"),
    ("after arithmetic shift", "echo $((1<<2)) && npx prisma migrate deploy", REMOTE, "deny"),
    ("after a here-string", 'cat <<< "x" && npx prisma migrate deploy', REMOTE, "deny"),
    ("pnpm --filter", "pnpm --filter api db:migrate", REMOTE, "deny"),
    ("npm -w", "npm -w api run migrate", REMOTE, "deny"),
    ("yarn workspace", "yarn workspace api db:seed", REMOTE, "deny"),
    ("db:studio", "pnpm db:studio", REMOTE, None),
    ("db:generate", "pnpm db:generate", REMOTE, None),
    ("db:check", "bun run db:check", REMOTE, None),
    ("inline env stays in its segment",
     "DATABASE_URL=postgres://localhost/x npx prisma migrate deploy; npx prisma migrate deploy", REMOTE, "deny"),
    # Re-review findings on PR #11.
    ("yarn runs a tool", "yarn prisma migrate deploy", REMOTE, "deny"),
    ("pnpm runs a tool", "pnpm drizzle-kit push", REMOTE, "deny"),
    ("yarn typeorm", "yarn typeorm migration:run", REMOTE, "deny"),
    ("yarn sequelize", "yarn sequelize db:migrate", REMOTE, "deny"),
    ("npm exec", "npm exec prisma migrate deploy", REMOTE, "deny"),
    ("pnpm dlx", "pnpm dlx prisma db push", REMOTE, "deny"),
    ("yarn supabase", "yarn supabase db push", "local", "deny"),
    ("yarn tool, read-only", "yarn prisma generate", REMOTE, None),
    ("timeout wrapper", "timeout 120 npx prisma migrate deploy", REMOTE, "deny"),
    ("time wrapper", "time npx prisma migrate deploy", REMOTE, "deny"),
    ("nohup wrapper", "nohup npx prisma migrate deploy", REMOTE, "deny"),
    ("dotenv wrapper", "dotenv -- prisma migrate deploy", REMOTE, "deny"),
    ("dotenv other file asks", "dotenv -e .env.production -- prisma migrate deploy", "local", "ask"),
    ("bash -c", 'bash -c "npx prisma migrate deploy"', REMOTE, "deny"),
    ("eval", 'eval "npx prisma migrate deploy"', REMOTE, "deny"),
    ("quoted $() asks", 'echo "$(npx prisma migrate deploy)"', "local", "ask"),
    ("backticks ask", "echo `npx prisma migrate deploy`", "local", "ask"),
    ("checkout -- file then commit", "git checkout -- README.md && git commit -m x", "master", "deny"),
    ("checkout a branch then commit", "git checkout feat/x && git commit -m x", "master", None),
]


def sh(cwd, *args):
    subprocess.run(args, cwd=cwd, env=ENV, check=True, capture_output=True)


def repo(path, branch=None):
    path.mkdir()
    sh(path, "git", "init", "-q", "-b", "master")
    sh(path, "git", "commit", "-q", "--allow-empty", "-m", "init")
    if branch:
        sh(path, "git", "checkout", "-q", "-b", branch)
    return path


def fixtures(root):
    dirs = {"master": repo(root / "master"), "feature": repo(root / "feature", "feat/x")}
    for name, env in ((REMOTE, "DATABASE_URL=postgres://u:p@db.example.com:5432/app"),
                      ("local", "DATABASE_URL=postgres://u:p@localhost:5432/app"),
                      ("compose", "DATABASE_URL=postgres://u:p@db:5432/app"), ("unresolved", None)):
        dirs[name] = root / name
        dirs[name].mkdir()
        if env:
            (dirs[name] / ".env").write_text(env + "\n")
    (dirs["compose"] / "compose.yaml").write_text("services:\n  db:\n    image: postgres\n")
    return dirs


def run(script, stdin, home=None, *args):
    env = dict(ENV, HOME=str(home)) if home else ENV
    r = subprocess.run([sys.executable, str(HOOKS / script), *args], input=stdin, capture_output=True, text=True,
                       env=env, timeout=10)
    return r.stdout.strip()


def guard_decision(command, cwd):
    out = run("guard.py", json.dumps({"tool_input": {"command": command}, "cwd": str(cwd)}))
    return json.loads(out)["hookSpecificOutput"]["permissionDecision"] if out else None


def stop_cases(root):
    """(name, passed) for the stop-check.py cases."""
    bare, work, home = root / "origin.git", root / "work", root / "home"
    sh(root, "git", "clone", "-q", "--bare", str(root / "master"), str(bare))
    sh(root, "git", "clone", "-q", str(bare), str(work))
    sh(work, "git", "checkout", "-q", "-b", "feat/done")
    sh(work, "git", "commit", "-q", "--allow-empty", "-m", "work")
    sh(work, "git", "push", "-q", "-u", "origin", "feat/done")
    sh(work, "git", "push", "-q", "origin", "--delete", "feat/done")  # squash-merged on GitHub, branch deleted
    run("stop-check.py", json.dumps({"cwd": str(work)}), home)
    log = home / ".claude" / "hooks" / "famiglia" / "stop-observe.jsonl"
    gone = ("merged branch with deleted remote is finished", not log.exists())
    log.parent.mkdir(parents=True, exist_ok=True)
    row = json.dumps({"repo": "r", "branch": "b", "reason": "unpushed"})
    log.write_text(f"{row}\nnot json\n{row}\n")
    out = run("stop-check.py", "", home, "--report")
    results = [gone, ("--report skips a corrupt line", "stops flagged: 2" in out and "skipped 1" in out)]

    def hint(tokens, session, cwd, synthetic_last=False):
        t = root / f"{session}-{tokens}.jsonl"
        usage = {"input_tokens": 10, "cache_read_input_tokens": tokens - 10, "cache_creation_input_tokens": 0}
        lines = [{"type": "user"}, {"message": {"usage": usage}}]
        if synthetic_last:  # an API error or interrupt after the last real reply
            lines.append({"message": {"model": "<synthetic>", "usage": {"input_tokens": 0, "output_tokens": 0}}})
        t.write_text("".join(json.dumps(x) + "\n" for x in lines))
        payload = {"cwd": str(cwd), "transcript_path": str(t), "session_id": session}
        out = run("stop-check.py", json.dumps(payload), home)
        return json.loads(out).get("systemMessage", "") if out else ""

    sh(work, "git", "checkout", "-q", "-b", "feat/open")
    sh(work, "git", "commit", "-q", "--allow-empty", "-m", "open")
    sh(work, "git", "push", "-q", "-u", "origin", "feat/open")
    sh(work, "git", "commit", "-q", "--allow-empty", "-m", "unpushed")
    clean, dirty = root / "clean", root / "dirty"
    for d in (clean, dirty):
        sh(root, "git", "clone", "-q", str(bare), str(d))
    (dirty / "new-file.txt").write_text("draft")  # untracked work on the default branch
    return results + [
        ("small context stays quiet", hint(60_000, "s1", clean) == ""),
        ("large context, finished work suggests /clear", "/clear" in hint(180_000, "s1", clean)),
        ("same step warns once", hint(190_000, "s1", clean) == ""),
        ("after /compact the warning restarts", hint(30_000, "s1", clean) == ""
         and "/clear" in hint(160_000, "s1", clean)),
        ("unfinished work suggests /compact", "/compact" in hint(160_000, "s2", work)),
        ("untracked work on the default branch suggests /compact", "/compact" in hint(160_000, "s3", dirty)),
        ("a synthetic last message is skipped", "/clear" in hint(170_000, "s4", clean, synthetic_last=True)),
    ]


def main():
    failed = 0
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp).resolve()
        dirs = fixtures(root)
        results = [(name, guard_decision(cmd, dirs[d]) == want) for name, cmd, d, want in GUARD_CASES]
        results.append(("garbage stdin", run("guard.py", "not json; git commit") == ""))
        results += stop_cases(root)
        timings = []
        for _ in range(5):
            start = time.perf_counter()
            run("guard.py", json.dumps({"tool_input": {"command": "ls -la"}, "cwd": str(root)}))
            timings.append((time.perf_counter() - start) * 1000)
    for name, ok in results:
        failed += not ok
        print(f"{'ok  ' if ok else 'FAIL'}  {name}")
    print(f"unrelated command: {min(timings):.0f} ms (best of 5)")
    print(f"{len(results) - failed}/{len(results)} passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
