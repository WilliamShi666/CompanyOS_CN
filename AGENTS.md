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

### Commit messages and PR text are public forever

Before committing or publishing, check the [public writing and guard rules](.agents/skills/compliance/references/public-writing.md).
Describe behavior. Exclude private links, infrastructure identifiers, business
figures, incident narratives, internal decisions, plans and pre-release security
details. Check PR text manually before merging. Never bypass hooks or use
`--no-verify`. Use **dotenvx-secrets** for secrets. Never track plaintext.

### EU data residency

Before adding a service, SDK, host or region receiving customer data, read
**compliance** and [EU residency](.agents/skills/compliance/references/eu-residency.md).
Recommend an EU option. If none exists, explain why, get approval before
building and repeat the reason in the PR. Update the boundary in
`apps/api/src/accounts/data-boundary.ts` in the same PR. Register new vendors
as subprocessors.

## Skills live in `.agents/skills/`

Read the relevant reference when its task applies. A bold skill name refers
to `.agents/skills/<name>/SKILL.md`. Before editing a module, check for local
`AGENTS.md` files along the path, even when starting at the repo root.

- For skills, runbooks or incident records, read [guide maintenance](.agents/skills/contributing/references/agent-guidance.md).
  Put runbooks in the owning skill's `references/`. Never add a root docs tree
  or cite missing paths. Add the corresponding `.claude/skills/` symlink for
  new skills. Use **ponytail** skills only on explicit request.
- Before migration work or review, deploy or release workflow changes,
  promotion planning or production incident response, search **learnings**.
  Use **migration** for schema work. After any incident or near-miss, append
  a ledger entry with [the entry script](.agents/skills/learnings/scripts/new-entry.sh) in the same session.

## Architecture: `@kortix/sdk` is the source of truth

Read [host and runtime rules](.agents/skills/sdk/references/host-architecture.md)
before changing backend access, authentication, sessions or streaming.

- Keep hosts thin. Use one `createKortix` client per host and
  `useSession(projectId, sessionId)` for the whole session lifecycle.
  No direct Kortix API fetches, duplicate state or host-specific transport.
- Use pi in kortixd, the Kortix runtime, transcript and capability contract.
  Never extend deprecated OpenCode integrations. Keep web re-export shims thin.
- Before editing `packages/sdk`, load **sdk**. Start with a failing test.
  Protect public exports including types, keep SDK references synchronized,
  and never bump the package version by hand. Run and report the skill's
  gates and shippability verdict each turn.

### API code conventions and SQL trace

Read [API rules](apps/api/AGENTS.md) before changing API code. They cover
route registration, service boundaries, workers, IAM, SQL tracing and lint.

### Frontend design standard

Before UI work, read [frontend checks and design references](.agents/skills/kortix-design-system/references/frontend.md).
Follow its surface-specific skill table, including managed design instructions
for app builders. For web, use [web rules](apps/web/AGENTS.md), **kortix-brand**
and **kortix-design-system**. Verify shared UI in both web and Electron.
Use the web package's typecheck script and run the design checks before handoff.

## Mobile versioning

**Mobile changes require a version bump.** Follow `apps/mobile/AGENTS.md`:
run `node apps/mobile/scripts/set-version.mjs --next` once per mobile task.
For example: `1.6.2` → `1.6.21` → `1.6.22` → `1.6.23`.
Keep major and minor unchanged. Commit every synchronized native version copy.
This also applies when shared-package changes alter mobile behavior.
Once a day (04:23 UTC), `Mobile TestFlight` builds iOS from `dev` for
TestFlight with the production API, when mobile app files changed since its
last successful run. Dispatch it for an urgent build. It does not submit App
Review or release to the App Store. See `apps/mobile/BUILD_GUIDE.md`.

## Testing philosophy

- During development run T0 for affected packages, named tests or flows and
  the real changed surface. Never run a full suite or a whole package's tests.
  Run each suite once per tree. The full gate runs on the release PR into `prod`.
- Read [verification rules](.agents/skills/testing/references/verification.md)
  for test selection, failures and required evidence. Verify each exposed
  surface independently, including changed defaults and alternate paths.
  A docs-only change no test reads needs no suite.
- For test infrastructure, CI or flow changes, read **testing**,
  [test commands and contracts](.agents/skills/testing/references/runner.md)
  and [the test guide](tests/README.md). Keep the existing test system.
- For browser work use **agent-browser** and [worktree sessions](.agents/skills/agent-browser/references/worktree.md).
  Check requests and visible results. Record the local demo for the PR.

### Authenticating to the live API

Use [local stack and authentication](.agents/skills/testing/references/local-stack.md)
for service setup, sandbox routing, encrypted environment files and local JWTs.
Use the worktree's assigned ports when working outside the primary checkout.

## Default delivery: verify in your box, self-merge to `dev`, verify on dev

Follow the [delivery procedure](.agents/skills/contributing/references/delivery.md)
for the numbered rules, evidence and commands.

1. Work on the canonical branch in its worktree.
2. Verify locally. Client-facing runtime contracts require a real session.
3. Use **contributing** for the PR into `dev` and **create-pr** for English
   title and body. Only add `test` or `preview` for an explicit run.
4. Merge `dev` into the canonical branch daily.
5. Self-merge with squash once verified and mergeable. Resolve failing checks
   or prove they are unrelated. Do not wait for approval to merge into `dev`.
6. Confirm the entire client-facing contract locally before merging and
   again on dev afterwards.
7. For a configured project deployment, verify the target repository and
   environment, then verify the merge SHA on each changed surface.
8. Repeat the changed behavior on that deployment. Report any verification
   gap. Never use an upstream deployment as proof for this project.

Before touching staging or production read **kortix-release** and
[environment rules](.agents/skills/kortix-release/references/environments.md).
Merging to `staging` or `prod`, running Promote to Production and moving
`:stable` each require explicit user approval.

## How to communicate

Lead with the result. Use short, active sentences, exact names and measured
evidence. Separate verified facts from assumptions. Report the branch, PR,
local commands and results, merge SHA, deploy run, live SHA and dev interaction
when applicable. Name any unverified behavior, blocker and next check.
