# Consigliere

Consigliere sets up Claude Code for people who ask for software in plain words. You say what you want; Claude picks the right flow, plans it, hands the code to subagents and checks their work. Hooks make sure the steps that matter run every time: a gate before each commit with code, a review before each merge, and your yes before anything goes live.

Most skills come from [famiglia-agent-skills](https://github.com/anilsoylu/famiglia-agent-skills). Everything installs under `~/.claude`, or wherever `CLAUDE_CONFIG_DIR` points.

## What happens when you ask

You don't need to know any skill names. Claude reads the request, starts the flow that fits, and tells you in a sentence what it is doing.

| You ask for | What runs |
| --- | --- |
| How something looks or feels: a screen, mobile, polish | `ui-flow` |
| A new feature, or something that is broken | `dev-flow`, starting with a plan for anything bigger than a one-spot fix |
| Whether it is ready to ship, or safe | the end stage of `dev-flow`, a production-readiness audit |
| Something is slow | `perf` |
| A new project | `kickoff`, before the first change |

A narrow request such as "animate this" or "review this diff" goes straight to its own skill.

Bigger work becomes a checklist in `plans/`. After each task Claude suggests `/clear`, and the next session picks up at the first unchecked item.

Before code is committed, `commit-gate` runs on the diff. Before a pull request opens, `/cpr` cleans the diff. Before a merge, `/review` runs, and Claude asks whether to publish, because in many projects a merge goes straight to your users. It also asks first before a force push, a history rewrite on a shared branch, or anything that touches production.

## How it works

```
                  Opus 5.5
             root / orchestrator
                      |
    +-----------+-----+-----+-----------+
    |           |           |           |
explorer     reader    researcher    writer
 Sonnet       Haiku      Sonnet       Haiku
read-only   read-only   read-only     prose
    |           |           |           |
    +-----------+-----+-----+-----------+
                      |
                   worker
                   Sonnet
                 writes code
                      |
                   tester
                   Sonnet
                      |
                  reviewer
                    Opus
                      |
                      v
                  Opus 5.5
             integrate + verify
```

The root decides and delegates. It makes small edits itself (up to 40 lines per edit and 2 code files per commit) and sends anything larger to `worker`. Search, file reading, docs research and outgoing prose go to the read-only roles, tests go to `tester`, and every finished diff gets one fresh look from `reviewer`, which never sees the plan behind it. The root reads each diff itself before it trusts a subagent's summary.

Pushes, pull requests and merges stay with the root. A named subagent only sees its brief, so Claude Code's auto-mode classifier reads a push from it as unrequested; when such a step has to run elsewhere, the root uses a `fork`, which carries the conversation.

| Role | Model | Effort | Tools | Writes |
| --- | --- | --- | --- | --- |
| `worker` | sonnet | medium | Read, Write, Edit, Bash, Grep, Glob, Skill | yes |
| `tester` | sonnet | high | Read, Write, Edit, Bash, Grep, Glob | tests only |
| `explorer` | sonnet | medium | Read, Grep, Glob | no |
| `reader` | haiku | low | Read, Grep, Glob | no |
| `researcher` | sonnet | medium | Read, Grep, Glob, WebFetch, WebSearch | no |
| `writer` | haiku | medium | Read, Grep, Glob, Skill | returns text |
| `reviewer` | opus | high | Read, Grep, Glob | no |

## Install

You need a current Claude Code (it ships Node) and Python 3.9 or newer (`python3`, `python`, or `py -3` on Windows). A few skills also need bash.

```bash
git clone https://github.com/anilsoylu/consigliere.git && cd consigliere && node install.mjs
```

The first run asks two things: the language Claude talks to you in, and the language for everything written into repos (English by default). The answers go to `~/.config/kickoff/profile.json`, which famiglia's `/kickoff` reads too. Without a terminal, pass `--chat-language` and `--repo-language`.

If Python is missing, the installer stops before writing anything and tells you how to install it. The safety hooks are Python, and without an interpreter they would fail silently.

You can run the installer again at any time. It backs up `settings.json` and any file you edited before replacing it, and merges its hooks without touching yours. Restart Claude Code afterwards.

### Settings it fills in

Only where you have no value of your own:

- `env.CLAUDE_CODE_SUBAGENT_MODEL`: `sonnet`, a default for agents that name no model.
- `model`: `opus` for the root.
- `attribution`: empty, so commits and pull requests get no Co-Authored-By line.
- `subagentPromptCacheTtl`: `1h`.
- `syncClaudeAiSkills` and `syncClaudeAiPlugins`: `false`.
- `skillOverrides`: `name-only` for the 16 non-code skills (SEO, marketing, growth), so their descriptions stay out of every session.

`node install.mjs --with-release-permissions` also adds allow rules for `git push`, `git tag` and the `gh pr` and `gh release` commands, so an unattended release isn't stopped at its first push.

`node doctor.mjs` checks the install: skills, the seven agents, hooks registered once, and a working Python. `--json` prints it machine-readable; `--probe` adds one short headless run that tests the gate against your Claude Code.

## What's inside

Skills: all of famiglia-agent-skills, synced byte for byte at the commit in `famiglia.lock.json`, plus consigliere's own `consig-upgrade`, 73 in total. Four files in `overlays/` change famiglia's `ui-flow`, `dev-flow` and `worker` agent so build steps go to a worker and plans live in `plans/`.

Rules: `orchestrator.md` (routing, delegation, what to do when something is denied) and `coding-discipline.md`.

Hooks:

- `orchestrator-gate.mjs` holds the root to its edit budget. Markdown, `plans/`, temp files and the config dir don't count, and subagents are never limited.
- `flow-gate.mjs` enforces the checkpoints above, makes Claude run `/kickoff` before the first code edit in a new project, and keeps pushes and merges out of named subagents. After `/clear` it names the next task in the open plan.
- `commit-language.mjs` catches Turkish in commit and PR text when your profile says the repo is English and the chat is Turkish.
- `comment-ratio.mjs` nudges when an edit adds more comments than code.
- `update-check.mjs` shows one line at session start when a newer release is out.
- famiglia's `guard.py` blocks commits on the default branch and migrations against a remote database, and asks before force pushes. Its `stop-check.py` won't let a session end with work left uncommitted or unpushed without saying what remains.

## Versions and upgrades

A release is numbered after the Claude Code version it was last tuned and tested against, so `2.1.339` means Claude Code 2.1.339. Type `/consig-upgrade`, or in a terminal:

```bash
cd consigliere && git pull && node install.mjs
```

If auto mode blocks `/consig-upgrade` (it can read a write into `~/.claude` as weakening oversight), run that line yourself, or type it in Claude Code with `!` in front.

The installer removes files an older release installed and this one doesn't ship, backing up any you edited. To keep your own version of a file, add its path to `"pins"` in `.consigliere-state.json`. `node uninstall.mjs` removes only what is still identical to what it installed.

## Contributing

`node scripts/sync-famiglia.mjs` updates the skills from famiglia; `--check` reports drift and any overlay whose famiglia original has changed.

`npm run ci` runs the tests on your machine and in a clean Linux container (set `CONSIGLIERE_CI_DOCKER_CONTEXT` to use a remote Docker host), plus the famiglia check and the release-tag check. `npm run ci -- --status` records the result on the commit. Windows isn't covered locally; the GitHub workflow can be started by hand.

[DESIGN.md](DESIGN.md) explains why each piece works the way it does. Read it before you change a hook.

## Limits

- The gate catches the root's mistakes; a determined shell command can still get around it, and the rules tell Claude not to try.
- Claude Code on the web and Projects load no user hooks or rules, so sessions there run without any of this.
- The auto-mode classifier can still block an action. Claude then stops and tells you in a sentence what was blocked.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Skills from famiglia-agent-skills keep their upstream licenses, collected in `LICENSES/`.
