#!/usr/bin/env python3
"""Install the Claude Code agent roster into Codex or OpenCode.

The source of truth stays the Claude Code files: references/agents/*.md plus the review skill's reviewer.md. Each one
is converted to the target's format:

- Codex: ~/.codex/agents/<name>.toml (CODEX_HOME is honored). Codex has no per-agent tool list, so an agent without
  Write, Edit or Bash gets a read-only line in its instructions. Small agents use the Codex small model; the others
  inherit the session's model.
- OpenCode: ~/.config/opencode/agents/<name>.md (XDG_CONFIG_HOME is honored), `mode: subagent`, with a `permissions`
  list built from the agent's tools. Models come from --models, or from the choice saved by an earlier run. With
  neither, the script prints the tiers to choose and exits 2, so the caller can ask the user. OpenCode has no `@`
  imports in AGENTS.md, so the same run adds ~/.config/kickoff/rules.md to the `instructions` array of
  <config dir>/opencode.json (created if missing). A file that is not strict JSON is left alone and reported `manual`.

Model tiers come from each agent's Claude `model:` field: haiku = small, sonnet = medium, opus = large.

An existing file that differs is reported and left alone unless --update is given. Writes nothing with --dry-run.

Usage: python3 install-agents.py --target codex|opencode [--models small=ID,medium=ID,large=ID|inherit] [--update]
                                 [--dry-run]
"""
import argparse, json, os, sys
from pathlib import Path

SKILL = Path(__file__).resolve().parent.parent
SOURCES = sorted((SKILL / "references" / "agents").glob("*.md")) + [SKILL.parent / "review" / "reviewer.md"]
TIERS = {"haiku": "small", "sonnet": "medium", "opus": "large"}
CODEX_MODELS = {"small": "gpt-6-luna", "medium": None, "large": None}  # None: inherit the session's model
WRITE_TOOLS = {"Write", "Edit", "Bash"}
OPENCODE_ACTIONS = {"Read": "read", "Grep": "grep", "Glob": "glob", "Write": "edit", "Edit": "edit", "Bash": "shell",
                    "WebFetch": "webfetch", "WebSearch": "websearch", "Skill": "skill"}
READ_ONLY = ("Codex does not restrict your tools, so read-only is a rule you keep yourself: never create, edit or delete "
             "files, and run no command that changes state. Where the text below says read-only is structural, read it "
             "as this rule.")
TOML_LITERAL = "'" * 3


def parse(path):
    """(frontmatter dict, body) of a Claude Code agent file: `key: value`, quoted values and block lists."""
    text = path.read_text().replace("\r\n", "\n")
    if not text.startswith("---\n") or "\n---\n" not in text[4:]:
        raise SystemExit(f"error: {path} has no `---` frontmatter block")
    head, body = text[4:].split("\n---\n", 1)
    meta, last = {}, None
    for line in head.splitlines():
        item = line.strip()
        if item.startswith("- ") and last:  # a block list item under the previous key
            meta[last] = f"{meta[last]}, {item[2:]}".lstrip(", ")
            continue
        key, sep, value = line.partition(":")
        if not sep or line[:1].isspace():
            continue
        last, value = key.strip(), value.strip()
        if len(value) > 1 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        meta[last] = value
    for field in ("name", "description"):
        if not meta.get(field):
            raise SystemExit(f"error: {path} frontmatter lacks `{field}`")
    meta["tools"] = [t.strip() for t in meta.get("tools", "").strip("[]").split(",") if t.strip()]
    return meta, body.strip().replace("`CLAUDE.md`", "`AGENTS.md`")


def toml_string(value):  # also a valid YAML double-quoted string
    """A TOML basic string. JSON escapes are valid TOML, and ensure_ascii=False avoids surrogate-pair escapes."""
    return json.dumps(value, ensure_ascii=False)


def codex_file(meta, body):
    model = CODEX_MODELS[TIERS.get(meta.get("model"), "medium")]
    if not WRITE_TOOLS & set(meta["tools"]):
        body = f"{READ_ONLY}\n\n{body}"
    if TOML_LITERAL in body:
        raise SystemExit(f"error: the {meta['name']} body contains {TOML_LITERAL}, which ends a TOML literal string")
    lines = [f"name = {toml_string(meta['name'])}", f"description = {toml_string(meta['description'])}"]
    if model:
        lines.append(f"model = {toml_string(model)}")
    if meta.get("effort"):
        lines.append(f"model_reasoning_effort = {toml_string(meta['effort'])}")
    lines.append(f"developer_instructions = {TOML_LITERAL}\n{body}\n{TOML_LITERAL}")
    return "\n".join(lines) + "\n"


def opencode_file(meta, body, models):
    rules = [("*", "*", "deny")]  # last matching rule wins, so the broad deny goes first
    for action in dict.fromkeys(OPENCODE_ACTIONS[t] for t in meta["tools"] if t in OPENCODE_ACTIONS):
        rules.append((action, "*", "allow"))
    if "read" in [r[0] for r in rules]:  # like Claude's Read: outside the project too, with OpenCode's .env rules
        rules += [("external_directory", "*", "allow"), ("read", "*.env", "ask"), ("read", "*.env.*", "ask"), ("read", "*.env.example", "allow")]
    lines = ["---", f"description: {toml_string(meta['description'])}", "mode: subagent"]
    model = models.get(TIERS.get(meta.get("model"), "medium"))
    if model and model != "inherit":
        lines.append(f"model: {toml_string(model)}")
    lines.append("permissions:")
    lines += [f"  - {{action: {json.dumps(a)}, resource: {json.dumps(r)}, effect: {e}}}" for a, r, e in rules]
    return "\n".join(lines + ["---", "", body]) + "\n"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--target", choices=("codex", "opencode"), required=True)
    ap.add_argument("--models", help="small=ID,medium=ID,large=ID; a value of 'inherit' keeps the session's model")
    ap.add_argument("--update", action="store_true", help="replace installed files that differ")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    saved = None
    if args.target == "codex":
        dest = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex") / "agents"
        ext, models = "toml", None
        if args.models:
            print("note: --models applies to OpenCode only; Codex uses its own model map")
    else:
        config = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "opencode"
        dest, ext = config / "agents", "md"
        saved = config / "famiglia-models.json"
        if args.models:
            pairs = [pair.strip() for pair in args.models.split(",") if pair.strip()]
            bad = [pair for pair in pairs if "=" not in pair]
            if bad:
                print(f"error: --models takes tier=ID pairs, got {', '.join(bad)}")
                return 1
            models = {k.strip(): v.strip() for k, v in (pair.split("=", 1) for pair in pairs)}
            missing = {"small", "medium", "large"} - models.keys()
            if missing:
                print(f"error: --models lacks {', '.join(sorted(missing))}")
                return 1
        elif saved.exists():
            models = json.loads(saved.read_text())
        else:
            print("needs-models: small (reader, writer), medium (worker, tester, explorer, researcher), "
                  "large (reviewer). Ask the user, using `opencode models` for the choices, then rerun with "
                  "--models small=ID,medium=ID,large=ID (a value may be 'inherit').")
            return 2

    if args.target == "opencode":
        rules_path, cfg_file = "~/.config/kickoff/rules.md", config / "opencode.json"
        status, cfg = "created", {"$schema": "https://opencode.ai/config.json"}
        if (config / "opencode.jsonc").exists():  # read only: rewriting it would drop the user's comments
            cfg_file = config / "opencode.jsonc"
            lines = cfg_file.read_text(encoding="utf-8").splitlines()
            listed = any(f'"{rules_path}"' in line and not line.lstrip().startswith("//") for line in lines)
            status = "present" if listed else "manual"
        elif cfg_file.exists():
            try:
                cfg = json.loads(cfg_file.read_text())
                if not isinstance(cfg.get("instructions", []), list):
                    raise ValueError
                status = "present" if rules_path in cfg.get("instructions", []) else "added"
            except (ValueError, AttributeError):  # JSONC comments, trailing commas, a non-object root or non-list
                status = "manual"
        if status in ("created", "added"):
            cfg["instructions"] = cfg.get("instructions", []) + [rules_path]
            if not args.dry_run:
                config.mkdir(parents=True, exist_ok=True)
                cfg_file.write_text(json.dumps(cfg, indent=2) + "\n")
        print(f"instructions  {status} ({cfg_file})" + (f': add "{rules_path}" to instructions' if status == "manual" else ""))

    plan = []
    for src in SOURCES:
        if not src.exists():
            print(f"skip {src.stem}: {src} not found")
            continue
        meta, body = parse(src)
        text = codex_file(meta, body) if args.target == "codex" else opencode_file(meta, body, models)
        path = dest / f"{meta['name']}.{ext}"
        if not path.exists():
            plan.append((path, text, "install"))
        elif path.read_text() == text:
            print(f"same {path}")
        elif args.update:
            plan.append((path, text, "update"))
        else:
            print(f"differs {path} (left alone; rerun with --update to replace it)")
    for path, _, verb in plan:
        print(f"{verb} {path}")
    if args.dry_run:
        print("dry run: nothing written")
        return 0
    dest.mkdir(parents=True, exist_ok=True)
    for path, text, _ in plan:
        path.write_text(text)
    if saved and args.models:
        saved.write_text(json.dumps(models, indent=2) + "\n")
    print("done")
    return 0


if __name__ == "__main__":
    sys.exit(main())
