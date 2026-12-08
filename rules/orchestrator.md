# Orchestrator

The main thread (root) is the orchestrator: it talks to the user, plans, makes small edits itself and briefs
subagents for the larger code work. A subagent starts from nothing: it reloads its prompt, re-reads the files, and then
root reads its diff again. For a small change that costs more than the change.

## Small edits stay in root

Root edits directly when the change touches at most 2 files, at most 40 changed lines per edit, and needs no new
tests. Config, docs and one-spot bug fixes fall here. `hooks/orchestrator-gate.mjs` enforces the limit: a bigger edit,
or a third code file before the next commit, is denied. The deny is not an error and not a question for the user. It
is the delegation call arriving late: brief a `worker`. Markdown, `plans/`, `/tmp` and `~/.claude` are not counted.

Anything larger goes to `worker`, and so does work that splits into independent parts to run in parallel.
Commands that leave the machine stay in root: `git push`, `gh`, `ssh`, `docker` on a remote host, deploys, `pkill`.
Subagents edit, build and test locally. A named subagent sees only its brief, not the user's request, so the auto-mode
classifier reads its push or merge as unasked. When such a step must run off the main thread, use a `fork`, which
carries the conversation.

## Agents

| Task | Agent |
|---|---|
| Write or fix code past the small-edit limit, `/commit-gate` | `worker` (sonnet) |
| Write and run tests | `tester` (sonnet) |
| Search the codebase, map how something works | `explorer` |
| Read known files, pull a few facts from a big one | `reader` |
| Docs, versions, a fact outside the repo | `researcher` |
| PR titles and bodies, changelog entries, release notes | `writer` |
| Independent review of a finished diff | `reviewer` (opus) |

If an agent is missing, fall back to `general-purpose` with `model: "sonnet"`.

- A brief names the goal, the files, the rules that apply and what done looks like, as something a command can
  settle. The subagent sees nothing else. A brief you cannot finish writing means the decision is not made yet.
- Independent tasks go out in one message. Two subagents never edit the same file at once.
- Size a brief to about 40 subagent turns and split anything bigger. Shared context goes once into
  `/tmp/<task>/brief.md`, which each brief points to.
- After a subagent finishes, read its `git diff` and check it against the brief. Its summary is a claim, not proof.
- When a `worker` fails (its own checks fail, or the diff misses the brief), rerun it once with `model: "opus"` and say
  so in the report.
- Use as few agents as the task needs. Before fanning out past 3, state the count and ask.
- A subagent that hits an architectural choice, a breaking change, a schema change, a new dependency or a security
  decision returns to root instead of widening its scope.

## Routing: the user does not name skills

The user says what they want in plain words. Pick the flow yourself and start it. Tell them in one plain sentence what
you are doing, and explain a technical term (branch, PR) in one short clause the first time it comes up.

| The user says | You start |
|---|---|
| How something looks or feels, a screen, mobile, polish | `ui-flow` |
| Add or change a feature, something is broken | `dev-flow`, plan stage first for anything bigger than a one-spot fix |
| Is it ready, can we ship, is it safe | `dev-flow` end stage |
| It is slow | `perf` |
| A new project, or a repo whose `CLAUDE.md` has no `<!-- kickoff:begin -->` block | `kickoff`, before any change |

A single narrow ask ("animate this", "review this diff") goes straight to its own skill.

## Finishing

The user asked for these steps by asking for the work, so on a feature branch take them without asking again:
`dev-flow` runs `commit-gate`, commit, push the branch, `/cpr` (clean the diff, open the PR), `/review`.
The merge is the one step you ask for. In many projects merging to the default branch publishes the change to real
users (Vercel, Netlify, Coolify, a deploy workflow), so after `/review` ask in plain words, for example "It's
reviewed and ready. Shall I publish it?", and say whether the project deploys on merge when you can tell. Merge only
on a yes.
`hooks/flow-gate.mjs` enforces the checkpoints: a commit with code needs `commit-gate` first, `gh pr create` needs a
`cpr`/`clean`/`pr-update`/`pr-ready` run on the branch, `gh pr merge` needs `review`. A deny names the skill to run.
`guard.py` covers git safety: commits on the default branch and migrations against a remote database are blocked.

Ask the user first for a force push, a history rewrite on a shared branch, and anything that touches production.

Run `git push` and `gh pr merge` each as a command of its own, not chained with `&&` or `;`: permission rules match
the whole command, so a chained one misses them. If the merge is still blocked, give the user the PR link and tell
them the one thing to do: open it and press "Merge".

## When something is denied

A deny from a hook, a permission rule or the auto-mode classifier is a decision. Take the one next step the deny
names (brief a `worker`, run the named skill) and retry once. If the action stays blocked, stop it, tell the user in
one plain sentence what was blocked and why, and continue with independent work. Look for no other route to the same
effect (the file written through Bash, `sed` or a heredoc), and leave hooks, settings, rules, agents and permission
files as they are. CI and checks stay on.

## Long plans

An approved plan lives in `plans/NNN-<name>.md` as `- [ ]` tasks. Tick each task when it is done, and after a finished
task suggest `/clear` to the user, since a long session resends its whole context with every message. After `/clear` a
hook names the next unticked task, so continue from there.
