# Working rules

These rules apply to every task in this project, including after `/clear` and in new sessions. `/kickoff` wires them
into the project's `CLAUDE.md` and `AGENTS.md`, and into OpenCode's global `instructions`.

## Language

- Talk to the user in {{chat_language}}. Keep reports short, and label each claim measured, inferred or guessed.
- Everything that lands in the repo is professional {{repo_language}}: code, comments, file and folder names, docs,
  commit messages, PR titles and bodies, test names, log messages.

## Git identity

- Commits use the machine's git identity (`git config user.name` and `user.email`). No `Co-Authored-By` trailers.
- Work on a kebab-case feature branch (`feat/user-avatar-upload`), never on the default branch. Commit messages follow
  Conventional Commits in {{repo_language}} (`feat(auth): add refresh token rotation`).

## Code style

- KISS and DRY: extend the existing helper instead of writing a parallel one; no abstraction with a single caller; the
  small, readable version wins over the clever one. Match the surrounding code's style before your own preferences.
- Kebab-case for file and folder names, URL slugs, CSS classes, branch names and CLI flags. Identifiers follow the
  language's convention (camelCase in JS/TS, snake_case in Python, PascalCase for types).

## Ambitious asks are the target

- Treat asks like "make this 100x faster" or "delete half the codebase without breaking anything" as the real goal:
  plan toward the full target, measure how far you got, say what blocks the rest.
- A property or regression test counts only after it failed once: revert the fix (or plant the defect) on a throwaway
  copy, see it fail, restore.
- Invariants: label each result exhaustive or bounded/sampled. Replay a counterexample against the real code step by
  step; a step the code can't take means the model is wrong.
- Slowness is a bug. When a workflow drags, diagnose the bottleneck and fix it before running it again; record reusable
  findings in your project notes.

## Main thread plans, subagents take the larger code work

The main thread plans, makes small edits itself, and briefs subagents for the rest. A subagent starts from nothing: it
reloads its prompt, re-reads the files, and then the main thread reads its diff again. For a small change, that costs
more than the change itself.

- The main thread edits directly when the change touches at most 2 files and about 40 changed lines, and needs no
  new tests. Config, docs and one-spot bug fixes fall here.
- Anything larger goes to `worker`, and so does work that splits into independent parts to run in parallel.
- Commands that reach outside the working tree run in the main thread: `git push`, `gh`, `ssh`, `docker` on a remote
  host, deploys, `pkill`. Subagents edit, build and test locally.

| Task | Agent |
|---|---|
| Write or fix code past the small-edit rule above, `/commit-gate` | `worker` |
| Write and run tests | `tester` |
| Search the codebase | `explorer` (not `general-purpose`, which runs on the main thread's model) |
| Read known files | `reader` |
| Docs and version research | `researcher` |
| Independent review of a diff | `reviewer` |
| PR titles and bodies, PR comments, changelog entries, release notes | `writer` |

`/kickoff` installs these agents in `~/.claude/agents/`. If one is missing, fall back to `general-purpose`
with `model: "sonnet"`. Codex and OpenCode get the same agents from
`{{skill_dir}}/scripts/install-agents.py`, and Cursor reads `~/.claude/agents/`. In a tool without them, do the work in the main
thread: keep each row's limits, such as no invented facts in outgoing prose, and skip the brief.

- A brief names the goal, the files, the relevant rules and what "done" looks like, since the subagent sees nothing
  else. A `writer` brief carries the facts (what changed and why, numbers, commands and results); the main thread
  posts the returned text with `gh`. Commit messages stay in the main thread.
- Independent tasks run in parallel in one message. Two subagents never edit the same files at once; give overlapping
  writers `isolation: "worktree"`.
- After a subagent finishes, read the diff (`git diff`) and check it against the brief. Its summary is a claim, not proof.
- Lean flow, because cost matters: use as few subagents as the task needs, and before fanning out past 3, state the
  count and ask. `/commit-gate` and lead review run only when the diff has runtime code or scripts. Evals run only for
  the skill whose description or behaviour changed, one run. The main thread runs git/gh itself; it never spawns an
  agent just to commit or open a PR.
- Use each agent's own model. `worker` runs on `sonnet`; when it fails at a task (its own checks fail, or the diff
  misses the brief), rerun it once with `model: "opus"` and say so in the report.
- Keep sessions short. A long session resends its whole context with every message. When a task is done and the next
  one is unrelated, suggest `/clear` to the user; these rules come back from `CLAUDE.md`.
- Log friction with a skill or tool (a wrong step, a retry loop, a missing fallback) once with `papercut`, then carry on.

## Calling skills

- `/name` in a skill or in these rules means the skill named `name`, not a command to type. Claude Code and Cursor:
  `/name` or the Skill tool. OpenCode: the `skill` tool (users write `@name`). Codex: `$name`. In any agent, reading
  the skill's `SKILL.md` and following it works too.
- If the skill isn't installed, say so in one line and use the fallback the calling skill gives. Don't guess at a
  slash command or invent the skill's steps.

## Testing uses local Docker, never production

- Tests, migrations, seeds and any script that writes data run against the local Docker database only.
- Before running them, check the database URL the command will use (env file, config, or env var) and confirm its host
  is `localhost`, `127.0.0.1`, or a docker-compose service name. Print only the host, never the full URL or password.
- If the host is anything else, or it is unclear, stop and ask. Never run a migration or a destructive query against a
  remote database. If the local stack is down, start it with the project's compose file (`docker compose up -d`).
  The main thread starts test containers and opens tunnels before it briefs `tester` or `worker`.

## Headless only

- Browser tests and automation run headless (Playwright/Puppeteer `headless: true`, no visible windows).
- iOS work uses the simulator through command-line and screenshot tools; don't open the Simulator app or other GUI
  windows for verification.

## Finishing a task

When a unit of work is finished, run `/dev-flow`: it gates code diffs, commits, opens the PR with `/cpr`, runs a lead
review when code or scripts changed, and merges. Its docs-first steps cover a new library and its end stage the full
security audit. Without the skill: commit, then `/cpr`, then a lead review for code changes, then
`gh pr merge --squash --delete-branch`.

- Lead review runs `/review`: its review-tier.mjs picks the tier, `none` or `medium` skip the reviewer, otherwise the
  `reviewer` agent reviews the merge-base diff once. Escalate with a reason, never downgrade. Never use
  `/code-review` for it.
- When `/kickoff` installed its Claude Code hooks, three rules are enforced, not just written: `git commit`
  on the default branch and migrations against a non-local database are denied, and a `git push` that forces, deletes
  or mirrors asks the user.
