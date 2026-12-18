# Kortix project

Own the outcome. Trace the affected path, fix the cause, and prove the result
through the user-facing surface. Include documentation, discoverability and
follow-up when shipping a feature. Respect release and communication permissions.
See [ownership and communication](.agents/skills/contributing/references/ownership.md)
when planning a handoff or launch.

## Repository and remotes

This project builds on Kortix. Check `git remote -v` and the tracking branch
of `dev`. In this checkout `custom/dev` is the project's base and PR target.
`origin` points to upstream Kortix. Use upstream for comparison and imports.
Target the project explicitly for pushes and PRs. In inherited skills, resolve
remote names by repository identity, including when a fresh clone uses `origin`
for this project. Upstream deployment commands and hosts are reference only.

## Plan before non-trivial changes

Name the problem, options and tradeoffs before writing code. When the approach
is open, ask the user and wait for the answer. Only skip planning for a typo,
one-line fix or mechanical rename. This takes priority over acting immediately.

## First, at session start: which canonical branch are you in?

- Before non-trivial changes, run `git worktree list` and `git branch -r`.
  Join the existing branch for the objective. Ask if the choice is unclear.
  Keep follow-ups together. Only the canonical branch opens a PR into `dev`.
- For new work, follow **worktree** and the [branch policy](.agents/skills/worktree/references/branch-policy.md).
  Run `pnpm worktree create --name <slug> --from custom/dev --yes --no-start`. Add `--db` for
  migrations, destructive data work or schema drift. Work in `../suna-<slug>`.
- Reserve the primary checkout for running and investigation. Read-only work
  and trivial single-file typo or comment fixes can stay on the current branch.
  Never switch someone else's worktree or kill a process you did not start.
- Run `pnpm test` only in a worktree with `.kortix-worktree.json`.
  A bare worktree can hit another session's stack.

## NEVER write customer data or PII into anything we publish or commit

Use synthetic fixtures and placeholders. Keep real evidence local in ignored
`output/`. Never publish customer or company names, people, contact details,
real IDs, customer hosts, content, logs or screenshots. This covers branches,
code, tests, artifacts, commits, PRs, issues and team messages. Remove any such
data you encounter on the same branch. Report affected `dev` SHAs to the user.
Never rewrite `dev` history.

## Required references by task

Check local `AGENTS.md` files along the path before editing. Skills live under
`.agents/skills/<name>/SKILL.md`. Read each applicable section below before
starting that work and follow its linked instructions. Combine sections for
cross-cutting changes. Paths in prose are relative to the repository root.

- [Publishing and data residency](.agents/skills/contributing/references/project-publishing.md)
  before commits, publication or adding data recipients. Never bypass hooks
  or track plaintext secrets. Get approval before building a non-EU exception.
- [Guidance and incident records](.agents/skills/contributing/references/project-maintenance.md)
  for skills, runbooks, migrations, deploy or release workflows, promotions and
  incidents. Search **learnings** first where required. Record incidents and
  near-misses this session. **ponytail** requires an explicit request.
- [Implementation](.agents/skills/contributing/references/project-implementation.md)
  for SDK, hosts, runtime, API, authentication, sessions, streaming, UI and
  mobile. Keep `@kortix/sdk` authoritative. SDK work starts with a failing
  test. Bump mobile versions even for shared changes affecting mobile.
- [Verification and local setup](.agents/skills/contributing/references/project-verification.md)
  before testing, CI, browser work, service setup or local authentication.
  Run affected T0, named checks and the changed surface. No full or package
  suites during development. Docs-only changes need no suite when no test
  reads them.
- [Delivery](.agents/skills/contributing/references/project-delivery.md)
  when planning delivery, opening a PR, merging or deploying. Verify locally,
  squash-merge to `dev` when eligible and verify again on the project deployment.

Before touching staging or production read **kortix-release** and
[environment rules](.agents/skills/kortix-release/references/environments.md).
Merging to `staging` or `prod`, running Promote to Production and moving
`:stable` each require explicit user approval.

## How to communicate

Lead with the result. Use short, active sentences, exact names and measured
evidence. Separate verified facts from assumptions. Report the branch, PR,
local commands and results, merge SHA, deploy run, live SHA and dev interaction
when applicable. Name any unverified behavior, blocker and next check.
