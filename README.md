# Consigliere

Consigliere is a set of rules, skills, agents and Claude Code hooks for people who ask for software in plain words. You say what you want. The root session picks the flow, decides the design, and hands code work to subagents. Hooks stop the steps that must not be skipped: a commit with code, a pull request, a merge.

Most skills come from [famiglia-agent-skills](https://github.com/anilsoylu/famiglia-agent-skills). Everything installs under `~/.claude`, or wherever `CLAUDE_CONFIG_DIR` points.

## What happens when you ask

You do not need to name a skill. The root reads the request, starts the flow that fits, and tells you in one sentence what it is doing.

| You ask for | What runs |
| --- | --- |
| How something looks or feels: a screen, mobile, polish | `ui-flow` |
| A new feature, or something that is broken | `dev-flow`. Bigger work starts with a plan. |
| Whether it is ready, whether it can ship, whether it is safe | `dev-flow`, end stage: the production-readiness audit |
| Something is slow | `perf` |
| A new project, or a repo whose `CLAUDE.md` has no kickoff block | `kickoff`, before any change |

A narrow request goes straight to its own skill, such as "animate this" or "review this diff".

Bigger work is saved as a plan in `plans/`: a checklist of tasks. After a task is done the root suggests `/clear`, and the next session starts at the first unchecked task.

Hooks enforce three checkpoints:

- Before a commit that contains code, `commit-gate` runs on the diff.
- Before a pull request opens, a handoff skill (`cpr`, `clean`, `pr-update` or `pr-ready`) runs on the branch.
- Before a merge, `review` runs, and then the root asks you whether to publish: in many projects a merge goes live.

The root asks you first before a force push, a history rewrite on a shared branch, or anything that touches production. If a merge is still blocked, it gives you the pull request link and tells you to press "Merge".

## How it works

The root (`opus`) picks the flow, decides the design, writes each brief, and then integrates and verifies the results. It makes small edits itself, within its edit budget. Other work goes to subagents:

- `explorer` finds code when its location is unknown.
- `reader` reads named files and returns the facts asked for, so a large file stays out of the root's context.
- `researcher` looks up docs and versions.
- `writer` writes prose that leaves the session: PR text, changelog entries, release notes.
- `worker` writes or fixes code past the small-edit limit.
- `tester` writes and runs tests. It edits test files only.
- `reviewer` reads a finished diff. It runs fresh and does not see the plan behind the change.

Results come back to the root. It reads the diff and checks it against the brief. A subagent's summary is a claim, not proof.

Pushes, pull requests and merges run in the root. A named subagent sees only its brief, not your request, so Claude Code's auto-mode classifier reads its push as unasked. When such a step has to run off the main thread, the root uses a `fork`, which carries the conversation.

## Requirements

- Claude Code, a current version. Node ships with it, and the hooks use it.
- Python 3.9 or newer, as `python3`, `python`, or `py -3` on Windows. famiglia's `guard.py` and `stop-check.py` hooks and several skills need it.
- Some skills need bash.

The installer checks for Python before it writes anything. If it finds none, it stops and prints how to install it.

## Install

```bash
git clone https://github.com/anilsoylu/consigliere.git && cd consigliere && node install.mjs
```

The first run asks two questions: the language Claude replies to you in, and the language of everything written into repos (default English). Your answers go to `~/.config/kickoff/profile.json`, the file famiglia's `/kickoff` reads. Without a terminal, pass `--chat-language` and `--repo-language`, or accept the defaults.

The hooks are registered during install. A later `/kickoff` finds them and adds nothing.

The installer is safe to run again. It backs up `settings.json` and any file you edited before it replaces it, and it merges its hooks without touching yours. Restart Claude Code afterward.

### Recommended settings

The installer fills these in only where you have no value of your own. It never changes a value you set.

- `env.CLAUDE_CODE_SUBAGENT_MODEL` is `sonnet`. This is a default only. An agent's own `model:` wins.
- `attribution` is `{ "commit": "", "pr": "" }`. Commits and pull requests get no Co-Authored-By line. This replaces `includeCoAuthoredBy`, which Claude Code deprecated.
- `model` is `opus` for the root.
- `subagentPromptCacheTtl` is `1h`.
- `syncClaudeAiSkills` and `syncClaudeAiPlugins` are `false`.
- `skillOverrides` sets `name-only` on these non-code skills: ai-seo, analytics, competitors, content-strategy, copywriting, cro, lead-magnets, link-building, programmatic-seo, schema, seo-audit, site-architecture, seo-agency, product-growth-audit, onboarding-optimization and almost-paid. `name-only` keeps the name in the skill list and keeps the description out of every session.

Earlier versions suggested `CLAUDE_CODE_DISABLE_1M_CONTEXT`, `CLAUDE_CODE_NO_FLICKER`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `CLAUDE_CODE_DISABLE_ADVISOR_TOOL` and `maxEffortLevel`. The installer no longer sets them, and values already in your `settings.json` stay. Two notes: `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` also turns off Remote Control, and the 1M context window is the default on Opus 5.5, which long sessions use.

`node doctor.mjs` checks the installed skills and the seven agents, and that famiglia's hooks are registered once. It fails when Python is missing. It warns when `includeCoAuthoredBy` is set without `attribution`, and when `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` is set, because that overrides every agent's model. `--json` is machine-readable; `--probe` adds one short headless run that checks the gate's payload assumption against your Claude Code.

## What's installed

### Skills

All of famiglia-agent-skills, copied byte for byte at commit `7c1320e` by `node scripts/sync-famiglia.mjs`, plus consigliere's own `consig-upgrade`. That makes 73 skills. Skills from 2.x that famiglia does not ship are gone. See the 2.1.339 entry in [CHANGELOG.md](CHANGELOG.md).

Four files are consigliere's changes on top of famiglia's. They live in `overlays/`:

- `ui-flow/SKILL.md`
- `dev-flow/SKILL.md` and `dev-flow/stages.md`
- kickoff's `worker` agent

They send build and fix steps to a `worker` subagent, and they keep one checklist plan in `plans/`.

### Rules

- `orchestrator.md`: what the root owns, the routing table, the brief every delegation carries, and what to do when a deny arrives.
- `coding-discipline.md`: minimum code, surgical edits, comments only where needed, and plain prose in the repo.

### Agents

| Role | Model | Effort | Tools | Writes |
| --- | --- | --- | --- | --- |
| `worker` | sonnet | medium | Read, Write, Edit, Bash, Grep, Glob, Skill | yes |
| `tester` | sonnet | high | Read, Write, Edit, Bash, Grep, Glob | tests only |
| `explorer` | sonnet | medium | Read, Grep, Glob | no |
| `reader` | haiku | low | Read, Grep, Glob | no |
| `researcher` | sonnet | medium | Read, Grep, Glob, WebFetch, WebSearch | no |
| `writer` | haiku | medium | Read, Grep, Glob, Skill | no, returns text |
| `reviewer` | opus | high | Read, Grep, Glob | no |

### Hooks

- `orchestrator-gate.mjs` sets the root's edit budget. The root may change at most 40 lines per edit, and touch at most 2 code or config files before the next commit. Markdown, `plans/`, temp files, `.claude/` folders and the config dir do not count. Subagents are never limited. The gate checks `Edit`, `Write` and `MultiEdit` only. It goes inert when `rules/orchestrator.md` is not installed.
- `flow-gate.mjs` enforces the three checkpoints above, and skips one whose skill is not installed. It denies root code edits in a repo without a kickoff block, until kickoff runs, and stops a named subagent from pushing, opening a pull request or merging. At session start it names the next unchecked task in the newest plan.
- `commit-language.mjs` blocks a commit, tag, or pull request text written in Turkish. It applies only when your repo language is English and your chat language is Turkish, as set in `~/.config/kickoff/profile.json`.
- `comment-ratio.mjs` nudges when an edit adds more comment lines than code. It never blocks.
- `update-check.mjs` shows one line at session start when a newer tag exists, and names `/consig-upgrade`.
- famiglia's `guard.py`, under `hooks/famiglia/`, blocks commits on the default branch and migrations against a database that is not local. It asks before force, delete and mirror pushes.
- famiglia's `stop-check.py`, under `hooks/famiglia/`, is installed with `--enforce`. When a session stops on a feature branch with uncommitted changes or unpushed commits, it blocks the stop once and asks the root to finish with `dev-flow` or say what remains. Past 150k tokens of context it suggests `/clear` when the work is done and `/compact` when it isn't.

### Optional

`node install.mjs --with-release-permissions` adds eight `Bash(...)` entries to `permissions.allow`: `git push`, `git tag`, `gh pr create`, `gh pr ready`, `gh pr edit`, `gh pr merge`, `gh pr reopen` and `gh release create`. The installer remembers the flag. Without it, the installer writes no `permissions` block.

## Upgrading from 2.x

Run `node install.mjs` again, or type `/consig-upgrade`. The installer:

- removes files that 2.x installed and this release no longer ships,
- backs up any of those you edited: skill files go to `<config>/.consigliere-backup/`, other files get a `.consigliere.bak` suffix,
- records every installed file and its hash in `.consigliere-state.json`.

Pins still work. Add a path, relative to the config dir, to `"pins"` in the state file, and the installer leaves that file alone.

If `/consig-upgrade` stops because a permission check blocked it (auto mode can treat a write into `~/.claude` as
weakening oversight), run the upgrade yourself. In a terminal:

```bash
cd consigliere && git pull && node install.mjs
```

Or type the same line in Claude Code with a `!` in front, so it runs as your own command. The first interactive run
asks your two languages; after an upgrade through Claude, `/kickoff` asks them instead.

## Uninstall

`node uninstall.mjs` removes its hook entries. It deletes each installed file that is still identical to what was installed. An edited file stays, and the uninstaller tells you. It does not revert the recommended settings.

## Keeping in sync with famiglia

For contributors. `node scripts/sync-famiglia.mjs` copies famiglia's skills, agents, LICENSES and the two Python hooks at the commit in `famiglia.lock.json`. It removes files in the directories it owns that famiglia does not ship. `--from` and `--ref` pick a different famiglia clone or commit.

`--check` lists drift, exits 1, and writes nothing. It reports an overlay as stale when famiglia has changed the file it replaces, and as an orphan when famiglia no longer has that file. After you refresh a stale overlay, delete its entry from `famiglia.lock.json` to accept it.

## Checks

For contributors. `npm run ci` runs the suite on the host and in a Linux container (set `CONSIGLIERE_CI_DOCKER_CONTEXT` to use a remote Docker host), plus the famiglia drift check and the release-tag guard. `npm run ci -- --status` records the result on the commit as `local-ci`. Windows is not covered by the local gate; the GitHub workflow can still be started by hand.

## Limits

- The gate stops mistakes by the root. It is not a sandbox. The edit budget does not look at Bash, so the root can still change a file through a shell command; the rules tell it not to.
- Cloud sessions (Claude Code on the web, and Projects) load no user-scope hooks or rules. They run with none of these gates.
- The auto-mode classifier can still deny an action. When that happens, the root stops and tells you in one sentence what was blocked and why.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Most skills come from [famiglia-agent-skills](https://github.com/anilsoylu/famiglia-agent-skills), and its licenses are copied into `LICENSES/`. Third-party skills keep the upstream licenses recorded there.
