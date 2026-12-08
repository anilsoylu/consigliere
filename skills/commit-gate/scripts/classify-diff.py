#!/usr/bin/env python3
"""Classify the diff the commit gate checks into runtime code, web assets and docs/config.

Default diff: staged + unstaged changes vs HEAD, plus untracked files. With an argument, the diff of that range
(`a..b`, `a...b`) or, for a branch name, of `<branch>...HEAD`.

Prints a CLASSIFY-DIFF block of `key: value` lines and always exits 0, so a skill can inject it at load time.

Usage: python3 classify-diff.py [range-or-branch]
"""
import os, re, subprocess, sys
from pathlib import PurePosixPath

LIST_MAX = 25
LOCKFILES = {"package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb",
             "Cargo.lock", "go.sum", "poetry.lock", "uv.lock", "Pipfile.lock", "Gemfile.lock", "composer.lock",
             "Podfile.lock", "pubspec.lock", "mix.lock", "flake.lock", "packages.lock.json"}
DOC_EXT = {".md", ".mdx", ".txt", ".rst", ".adoc"}
DOC_NAMES = {"LICENSE", "LICENCE", "NOTICE", "AUTHORS", "CODEOWNERS", "CHANGELOG", ".gitignore", ".gitattributes",
             ".editorconfig", ".dockerignore", ".prettierignore", ".eslintignore", ".nvmrc", ".node-version"}
CONFIG_EXT = {".json", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".properties", ".plist", ".xml", ".lock"}
ASSET_EXT = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".svg", ".ico", ".bmp", ".mp4", ".webm", ".mp3",
             ".css", ".scss", ".sass", ".less", ".styl", ".woff", ".woff2", ".ttf", ".otf", ".eot", ".html", ".htm",
             ".map"}
BUNDLER = re.compile(r"^(vite|vitest|webpack|rollup|rolldown|esbuild|postcss|tailwind|babel|next|nuxt|astro|svelte|"
                     r"remix|metro|turbo|tsup|parcel|rspack|uno|panda|vue)\.config\.|^(ts|js)config.*\.json$|"
                     r"^\.babelrc|^\.postcssrc|^\.browserslistrc$|^browserslist$")
BUNDLE_DIRS = {"dist", "build", "public", "static", "out", ".next"}
CI = re.compile(r"^(\.github/workflows/|\.github/actions/|\.circleci/|\.buildkite/|\.gitlab-ci|\.gitlab/|"
                r"azure-pipelines|bitbucket-pipelines|Jenkinsfile|\.travis\.yml|\.drone\.yml|\.woodpecker)")
CODE_EXT = {".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".vue", ".svelte", ".astro", ".py", ".go",
            ".rb", ".rs", ".java", ".kt", ".kts", ".swift", ".m", ".mm", ".php", ".c", ".h", ".cc", ".cpp", ".hpp",
            ".cs", ".fs", ".scala", ".dart", ".ex", ".exs", ".erl", ".clj", ".lua", ".pl", ".r", ".jl", ".zig",
            ".sql", ".sh", ".bash", ".zsh", ".ps1", ".gradle", ".wasm"}
RUNTIME_NAMES = {"Dockerfile", "Containerfile", "Makefile", "Procfile", "package.json", "go.mod", "Cargo.toml",
                 "pyproject.toml", "requirements.txt", "Gemfile", "composer.json", "build.gradle", "pom.xml",
                 "deno.json", "bunfig.toml", "pubspec.yaml", "mix.exs", "Podfile"}
# Line-comment prefixes per extension, for the comment-only check. `#` only where it starts a comment.
HASH = {".py", ".rb", ".sh", ".bash", ".zsh", ".pl", ".r", ".jl", ".ex", ".exs", ".ps1"}
SLASH = {".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".go", ".rs", ".java", ".kt", ".kts", ".swift",
         ".m", ".mm", ".php", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".fs", ".scala", ".dart", ".zig", ".gradle",
         ".vue", ".svelte", ".astro"}


def git(*args):
    r = subprocess.run(["git", *args], capture_output=True, text=True)
    return r.returncode, r.stdout


def classify(path):
    p = PurePosixPath(path)
    name, ext = p.name, p.suffix.lower()
    if CI.match(path):
        return "docs", "ci"
    if name in LOCKFILES:
        return "docs", "lockfile"
    if ext in DOC_EXT or name in DOC_NAMES or name.split(".")[0] in DOC_NAMES:
        return "docs", None
    if BUNDLER.match(name):
        return "assets", "build config"
    if ext in ASSET_EXT or name.endswith((".min.js", ".bundle.js", ".chunk.js")):
        return "assets", None
    if ext in {".js", ".mjs", ".cjs"} and BUNDLE_DIRS & set(p.parts[:-1]):
        return "assets", "bundle"
    if ext in CODE_EXT or name in RUNTIME_NAMES or name.startswith(("Dockerfile", "docker-compose", "compose.")):
        return "runtime", None
    if name.startswith(".env"):
        return "docs", "env"
    if ext in {".csv", ".tsv", ".jsonl", ".ndjson"}:
        return "docs", "data"
    if ext in CONFIG_EXT or name.startswith(".") and ext in {"", ".json", ".yml", ".yaml", ".js", ".cjs"}:
        return "docs", "config"
    return "unknown", None


def comment_only(diff_args, path):
    """True when every changed non-blank line of a code file is a comment line."""
    ext = PurePosixPath(path).suffix.lower()
    prefixes = ("#",) if ext in HASH else ("//", "/*", "*", "*/") if ext in SLASH else None
    if not prefixes:
        return False
    rc, out = git("diff", "-U0", "--no-color", *diff_args, "--", path)
    lines = [l[1:].strip() for l in out.splitlines() if l[:1] in "+-" and not l.startswith(("+++", "---"))]
    lines = [l for l in lines if l]
    return rc == 0 and bool(lines) and all(l.startswith(prefixes) and not l.startswith("#!") for l in lines)


def main():
    print("CLASSIFY-DIFF")
    rc, top = git("rev-parse", "--show-toplevel")
    if rc:
        r = subprocess.run(["git", "--version"], capture_output=True, text=True)
        if r.returncode:  # e.g. a sandbox that blocks the git binary
            first = (r.stderr or r.stdout).strip().splitlines()[:1]
            print(f"error: git is not runnable here ({first[0][:100] if first else f'exit {r.returncode}'})")
        else:
            print("error: not a git repo; nothing to classify")
        return
    os.chdir(top.strip())
    arg = sys.argv[1] if len(sys.argv) > 1 else ""
    if arg.startswith("-"):  # a range, never a git option such as --output=<file>
        print(f"error: {arg!r} is not a range or branch name")
        return
    if arg:
        diff_args = [arg if ".." in arg else f"{arg}...HEAD"]
        scope = diff_args[0]
    else:
        diff_args = ["HEAD"] if git("rev-parse", "--verify", "-q", "HEAD")[0] == 0 else ["--cached"]
        scope = "HEAD + working tree (staged, unstaged, untracked)"
    rc, out = git("diff", "--name-status", "-z", *diff_args)
    if rc:
        print(f"scope: {scope}")
        print(f"error: git diff {' '.join(diff_args)} failed; check the range name")
        return
    files, parts = [], out.split("\0")
    i = 0
    while i < len(parts) - 1:
        status = parts[i]
        n = 2 if status[:1] in "RC" else 1
        files.append((status[:1], parts[i + n]))
        i += n + 1
    if not arg:
        _, untracked = git("ls-files", "--others", "--exclude-standard", "-z")
        files += [("?", f) for f in untracked.split("\0") if f]
    print(f"scope: {scope}")
    if not files:
        print("files: 0")
        print("result: no diff")
        return
    groups = {"runtime": [], "assets": [], "docs": [], "unknown": []}
    for status, path in files:
        cat, why = classify(path)
        if cat == "runtime" and status in "MR" and comment_only(diff_args, path):
            cat, why = "docs", "comment-only"
        groups[cat].append(f"{status} {path}" + (f" ({why})" if why else ""))
    counts = ", ".join(f"{k} {len(v)}" for k, v in groups.items())
    print(f"files: {len(files)} ({counts})")
    for k, v in groups.items():
        if v:
            more = f", ... +{len(v) - LIST_MAX} more" if len(v) > LIST_MAX else ""
            print(f"{k}: " + ", ".join(v[:LIST_MAX]) + more)
    code = len(groups["runtime"]) + len(groups["unknown"])
    if code or groups["assets"]:
        print(f"perf: run (runtime {len(groups['runtime'])}, unknown {len(groups['unknown'])}, "
              f"assets {len(groups['assets'])})")
    else:
        print("perf: skip (no runtime code or web assets)")
    print(f"perf-web-assets: {'yes' if groups['assets'] else 'no'}")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # never fail a skill load
        print(f"error: {type(e).__name__}: {e}")
    sys.exit(0)
