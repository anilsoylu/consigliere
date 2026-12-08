# Stages

One section per stage. To add a prompt: put it in `references/`, add a line to the stage where it belongs, and add a
row to the table in SKILL.md if it changes what the stage runs.

## plan

Goal: decide how to build it before writing it, with the failure modes on the table.

1. Read `references/guardian/core.md` (role, core instructions, working procedure). It's the standing brief for the whole flow.
2. Map the feature's data flows and trust boundaries. Pick the guardian sections that apply and read only those:
   auth/users/input → `references/guardian/A-appsec-identity.md` · schema/queries → `references/guardian/B-database.md` · multiple services/retries → `references/guardian/C-distributed.md` ·
   cache/queue/async → `references/guardian/D-cache-queues.md` · new endpoints/webhooks → `references/guardian/E-http-api.md` · infra/deploy → `references/guardian/F-cloud-infra.md`, `references/guardian/H-delivery-release.md` ·
   load/latency/logging → `references/guardian/G-capacity-observability.md` · uploads/buckets/spend → `references/guardian/I-storage-cost.md` · client data fetching/real-time UI → `references/frontend-data.md`.
   Check the repo's manifests first (package.json, go.mod, compose/infra files) so you know which technologies exist.
   Skip items whose `Only if` condition doesn't hold and items for tech the repo doesn't use; don't evaluate them one by
   one. List them in a single report line, e.g. `N/A: GraphQL, gRPC, mTLS (not used)`.
3. If the feature matches a row in `references/backend-patterns.md`, use that row as the design checklist.
4. Run the **short** resilience check: two lines each from `references/review-questions.md` → "If the server dies"
   and "When it scales". It's for decisions that are expensive to change later (where state lives, idempotency,
   what's synchronous). Leave the rest to the end stage.
5. For non-trivial work, the approved plan lives in one place in the repo: `plans/NNN-<slug>.md` (the next number, in
   the repo's naming style). Write it as a checklist of tasks (`- [ ]`). Plan mode's plan file may be the draft, but
   the repo file is the copy that counts. End with that file's full absolute path, not a second copy, and get approval
   before coding. After each task is done and committed, tick it (`- [x]`) and suggest `/clear`. A new session
   continues from the first unticked task of the newest plan.

## build

Goal: write the change the way this repo already writes code.

1. Follow existing conventions (CLAUDE.md, neighbors of the file being changed). Extend existing helpers instead of adding parallel ones.
2. UI work: `/ui-flow` picks and runs one of Emil Kowalski's design flows. React/Next.js: `vercel-react-best-practices` (both ship
   with famiglia), plus `vercel:nextjs` / `vercel:shadcn` when the repo uses them and the Vercel plugin is installed. Client code that
   fetches or subscribes to backend data: `references/frontend-data.md`.
3. Keep the guardian sections chosen in plan in mind as you write: server-side authz, input validation, timeouts,
   idempotency, no secrets in code or logs. Add tests for the meaningful behavior, following `references/testing.md`
   (a bug fix starts with a failing test that reproduces it).
4. Run the repo's own checks that are cheap (typecheck, unit tests for touched code) before calling it done.
5. With subagents: code past the small-edit limit (a few lines in one or two files) goes to a `worker` subagent. Its
   brief has the plan task, the files, the conventions to follow and the acceptance check. The worker runs the
   typecheck and build. The controller runs the tests or the verifier for the result and reads the diff itself. Without
   subagents, write the code yourself.

## review

Goal: catch what's wrong with the code just written while it's fresh, before it's committed.

1. Answer `references/review-questions.md` → "After implementing" against the diff, in its own section of the reply:
   each inefficiency with `file:line`, or "none found".
2. Run `/review` on the diff. It picks a tier first; `none` or `medium` means no reviewer runs, and that's a normal result.
3. Run `/simplify` for reuse and dead code.
4. Check the diff's tests against `references/testing.md` → "Review checks".
5. Fix what the user agrees to. Suspected performance issues go to the commit stage's perf step to be measured. Don't fix them by guess here.
6. End by naming the next stages: `/commit-gate` (perf → optimize → security-audit) on the final diff, then `/cpr`
   (clean → PR) into the default branch (main/master).

## commit

Goal: nothing gets committed without going through perf, optimize and security.

1. Run `/commit-gate`. It classifies the diff, runs perf → optimize → security-audit on it, and returns one report.
2. Blockers in the report: fix them (or get the user's call) and run the gate again on the new diff.
3. Commit only when the user asked to. Use topical commits that describe the change.

## merge

Goal: get the branch into the default branch (main/master) through a clean PR.

1. Make sure every commit on the branch passed the gate before it was committed. Gate only the commits that skipped
   it; don't gate the whole branch again.
2. Run `/cpr`. It runs clean → pr-update and ends with the PR link. `/cpr` never merges; the next two steps are this stage's.
3. If the user asked to merge in this request ("merge to main/master", "master'a merge et"): wait for checks
   (the repo's local CI script with `--status` when it has one, else `gh pr checks --watch`), merge with the repo's usual method, then check out the default branch and pull. A red check
   stops here with the failing check named; failing CI and review threads go to `pr-ready`. No merge asked → stop at the PR.
4. Run any later step the user asked for that the repo documents (a deploy script, a release command) yourself, and
   verify its result before saying it's done. Hand back only what needs the user's device, account or decision.
5. End with the PR as a markdown link: number and full URL.

## end

Goal: the honest "is this production ready" answer, with evidence.

1. Run the full production-readiness audit, read-only. Read `references/audit/` in order:
   `references/audit/00-principles-and-format.md` → `references/audit/phase-0-docs.md` → `references/audit/phase-1-repo-facts.md` → `references/audit/phase-2-checklist.md` →
   `references/audit/phase-3-engineering.md` → `references/audit/phase-4-report.md`. The report format in phase-4 is required.
2. Answer the full `references/review-questions.md` → "Resilience and scale" (improve / server dies / scale) for
   this system, and put it in the report next to the scorecard.
3. Cover the audit's security items with `/security-audit` in **guidance mode**. Then offer its **full audit mode** as a
   separate step: it's multi-agent and expensive (a 7-file repo took ~20 min and ~250k tokens in testing). Run it only when
   the user says yes or asked for a full security audit. Its artifacts go outside the repo. Link its findings into the
   prioritized fix list without copying them twice.
4. No fixes during the audit. After the user picks fixes, each one goes back through build → review → commit.
