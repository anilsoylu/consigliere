# Design notes

Why each piece is shaped the way it is. The README says what Consigliere does and how to install it. This file says why it works that way. Read it before you change a hook. Most of what looks arbitrary here is a bug someone already hit.

## Who it is for

Most users are not developers. They say what they want in plain words, and they should not need to know the order of the work. So the root picks the flow, and hooks enforce the checkpoints.

Users do not name skills. So every deny message and every context line is written for the model, and it names the one skill to run.

## The topology

Version 1 ran an advisor. The main loop could take its advice or ignore it. The gate covered only `Edit`, `Write` and `MultiEdit`, so a decision could still reach the repository through Bash.

Version 2 moved the tools. The root decided, and subagents made every code change. Its gate denied the root every Bash command that was not on an allow-list.

Version 2.1.339 (the first numbered after the Claude Code release it targets) keeps the root out of large code changes and drops the Bash allow-list. In 2.x, a strict gate and a workflow rule sent the model looking for other routes around each denial. Claude Code's auto-mode classifier flags those attempts. Now the root has a small edit budget, checkpoints at commit, pull request and merge, and a short rule set.

## The edit budget

`orchestrator-gate.mjs` runs before every `Edit`, `Write` and `MultiEdit`. It tells the root from a subagent by `agent_id`. Claude Code puts that field in the hook payload only inside a subagent, so its absence means the root is calling. A `permissions.deny` rule cannot express this, because deny rules apply to subagents too. The field belongs to Claude Code, so the gate reads it as a non-empty string.

The budget is 40 changed lines per edit and 2 code or config files per commit. The count resets when HEAD moves. Markdown, `plans/`, temp dirs and the config dir are exempt. Prose and plans are the root's own work. Paths are resolved with `realpath` before the check, so a symlink cannot carry a write out of an exempt directory. Subagents are never limited.

The numbers are fixed so the gate can check them without judging.

Deleting `rules/orchestrator.md` turns the gate off.

## Checkpoints

`flow-gate.mjs` checks the steps that must not be skipped, at the tool call where they can be seen. Users do not name skills, so the hook marks a skill as run when the model calls it, or when the user types its slash command.

- A commit with code needs `commit-gate` on this diff since the last commit. A commit that touches only Markdown passes.
- `gh pr create` needs `cpr`, `clean`, `pr-update` or `pr-ready` on the current branch.
- `gh pr merge` needs `review` since the last merge.
- A root code edit in a repo without a kickoff block is denied until kickoff runs.

A checkpoint whose skill is not installed is skipped, so a deny never names a skill that is not there.

Markers are plain files in the temp dir, keyed by repo and branch. The PR marker is cleared when a PR opens, so one handoff covers one PR.

The hook fails open. Anything it cannot parse passes. A false positive blocks work that no rewrite can unblock. A miss only leaves things as they were.

## Outward commands stay with the root

A named subagent (`worker`, `tester`, `general-purpose` and the rest) sees only its brief, not the user's request. The auto-mode classifier judges an action against what the user asked for, so a push or merge from such a subagent reads as unasked and gets denied. `flow-gate.mjs` stops a named subagent's `git push`, `gh pr create`, `gh pr merge`, `gh pr ready` and `gh release create` before the classifier sees them, and tells it to report back. The root runs those steps. A `fork` carries the conversation, so it passes.

The rules also say to run `git push` and `gh pr merge` as commands of their own. Permission rules match the whole command, so a chained one misses an allow rule the user wrote.

## Deny messages and rules

Every deny gives one next step and tells the model not to route around the check. The rules tell the root to stop when something stays blocked. The root then tells you in one plain sentence what was blocked, and continues with work that does not depend on it.

A strict gate with no next step pushes the model to look for another route to the same effect. That is the behavior the auto-mode classifier flags. A deny that names one step gives the model something to do.

Two rules load every session: `orchestrator.md` and `coding-discipline.md`. They stay short because they load every time. The gate enforces the boundary. The rule only has to say what to do when a deny arrives. Absolute "never" statements appear only where a hook enforces the same thing: a rule that forbids what the tools allow makes normal steps look like violations.

## Skills come from famiglia

Most skills are famiglia's. consigliere copies them at the commit in `famiglia.lock.json` and does not hand-edit them. The sync script is the only writer of those files, so the skills match upstream byte for byte. famiglia itself is never changed for consigliere's needs.

Four overlay files replace upstream files of the same name. They exist because the flow changed. `ui-flow` and `dev-flow` send build and fix steps to a `worker` subagent. The plan is kept as one checklist in `plans/`, so no separate plan-capture hook is needed.

The lock records the upstream blob each overlay was written against. When upstream changes that file, `--check` reports the overlay as stale. The overlay then needs a review before the lock entry is removed.

## Agents

Each role has the tools its job needs and no more. Read-only roles have no Write, Edit or Bash. Only `worker` and `tester` have write tools, and `tester` is told to edit test files only.

The `reviewer` runs fresh. It did not write the change and did not see the plan behind it. It checks the diff against the original requirement when the caller passes one. A reviewer that read the justification would tend to agree with it, so the justification is not passed.

## Recommended settings

The installer fills these in only where you have no value. Once a value is in `settings.json`, there is no way to tell a gap the installer filled from a choice you made. So the installer never changes one.

- `model: opus` for the root. The root spends the most tokens and makes the decisions.
- `CLAUDE_CODE_SUBAGENT_MODEL: sonnet` is only a default. An agent file's own `model:` wins, so each role keeps its model.
- `subagentPromptCacheTtl: 1h`. A delegation that waits on a sibling can outlive the default 5 minutes. Then the next delegation to the same agent pays for the prompt again.
- `syncClaudeAiSkills` and `syncClaudeAiPlugins: false`. Skills synced from claude.ai would land beside the installed set without review.
- `skillOverrides` set to `name-only` for the non-code skills. The name stays in the list. The description leaves every session's context.
- `attribution` replaces `includeCoAuthoredBy`, which Claude Code deprecated.

Auto-compaction is left on. Users who do not know `/compact` would otherwise run into the context limit; `stop-check.py` and the plan's `/clear` step keep sessions short instead.

## Python

`guard.py` and `stop-check.py` are Python. A hook whose interpreter is missing fails without blocking. The guard would then vanish silently while everything looked installed. So the installer checks for Python first and writes nothing when it is missing. It prints how to install Python.

## Commit language

The commit-language hook reads `~/.config/kickoff/profile.json`. It applies only when the chat language is Turkish and the repo language is English. Speak whatever you like in the session. What lands in the repository is in the repo language, and the hook catches a leak while the text can still be rewritten. It never enforces a language the user did not choose.

## Installer, doctor and state

The state file records every installed file with its hash, as a map from path to hash. An upgrade compares each file against its recorded hash. A state file from 2.x has no map, so the installer falls back to the hashes of the files 2.x shipped. A file is backed up before removal only when it differs from what was installed.

Opt-in flags are kept in the state file, so later runs keep them.

The doctor checks the installed files and the registered hooks. It reports a file you edited rather than flagging it as broken.

## Choices that hold it together

- Enforce with hooks, not prompts. A prompt is advice the model can drift from. A hook runs at the tool call.
- A gate stands down when what it enforces is not installed: the edit budget without `rules/orchestrator.md`, a checkpoint without its skill.
- Every deny names one next step. The model should not have to guess what passes.
- Skills are synced, not edited in place. Local changes are overlays with a recorded base, so upstream drift shows up in `--check`.
