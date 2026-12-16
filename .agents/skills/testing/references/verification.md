# Testing and verification

## Testing philosophy: one gate at Promote to Production, everything else fast

Testing reset, 2026-10-16. Latency is the core concern. Development must be
fast enough to push and break things on `dev`. The full suite runs once per
release, at Promote to Production, and nowhere else. The rules:

1. **Never run a full suite during development, and never a whole package's
   tests.** No multi-minute run on your box, on a PR into `dev`, or on a push
   to `dev`. Verify only what you changed: T0 for the packages you touched,
   the test files that cover the change, named one by one
   (`pnpm --filter <pkg> test <file>`), and the change itself through its real
   surface. Running all 2,129 `apps/web` tests to check one component is the
   anti-pattern this rule exists for.
2. **One gate: the release pull request into `prod`.** Promote to Production
   runs the whole suite there, once, and every check must be green. It is the
   only check that blocks anything.
3. **Test at the boundaries users touch:** the HTTP API, the CLI, the
   `@kortix/sdk` public surface, DB migrations, and a few browser journeys on
   the money path. Never test internal calls or source text.
4. **Run each suite once per tree.** A tree that ran is not run again.
5. **A red suite is worse than none.** A test that fails twice without a bug is
   fixed or deleted the same day. Do not park it in quarantine.
6. **Delete on red.** A unit test that goes red on a refactor with no bug is
   deleted, not updated. Keep unit tests only for logic that is hard to get
   right: money and credits, parsers, the streaming protocol, permission
   decisions, crypto and secrets.
7. **Small, isolated tests.** Every test file runs standalone in seconds. When
   the test that covers your change takes more than ~10 s, or drags in setup
   that has nothing to do with it, split it into a smaller isolated test as
   part of the same change. Fake the clock; never sleep on real time.

| Tier | Contents | Runs |
|---|---|---|
| T0 static | `tsc`, lint, architecture checks, migration lint | anytime, seconds per package |
| Targeted | the one test file or flow that covers your change | on your box, seconds |
| Release suite | contract lanes (flows, DB, packages) on the release tree, the deployed smoke and the browser journeys against staging, CI, CodeQL, scanners | once per release, on the pull request into `prod` |

| Where | What runs | Blocks? |
|---|---|---|
| Your box | T0 for the packages you touched, the targeted test, and the real surface: the route with curl, the CLI process, the page with agent-browser | your judgment |
| Pull request into `dev` | isolated authorization HTTP fixture; other test or preview lanes only when a person adds `test` or `preview` | no |
| Push to `dev` | seconds-long guards: `secret-scan`, `secrets-guard`; path-gated `DB Migrations` / `i18n-catalogs` / `Terraform Apply Global` / `deploy-api-router-dev` | no |
| Nightly on `dev` | `Tests` `core` and `packages` lanes, no browser: a red night comments the failures on the commit, so they are ready to fix before a promote. `Mobile TestFlight` (04:23 UTC): one iOS build when mobile app files changed since its last successful run | no |
| Pull request into `staging` | nothing: Promote to Production opens and merges it | no |
| Pull request into `prod` | the release suite, once (`full suite + quality gates`) | **yes, the only gate** |

**A Mac never runs a suite.** On macOS `pnpm test` refuses a suite-wide run
(plain, `--full`, `--packages-only`, `--browser-only`, `--db-only` with no path
filter) and exits `2`. Concurrent suites can exhaust a shared machine.
Run one flow
(`pnpm test -- --id <ID>`), one DB suite path, or one package's test file.
`KORTIX_FULL_TEST=1` overrides only when a person asks. Every package `test`
script refuses the same way: `pnpm --filter <pkg> test` with no file exits `2`
(`scripts/test-guard.mjs`). Pass the file(s), `pnpm --filter <pkg> test <file>`,
or a name filter after `--`: `pnpm --filter <pkg> test -- -t <name>`. CI and
Linux run the full suite.

## You CAN run and verify everything end-to-end. Do it.

This repo ships a **complete, runnable local stack with live cloud sandboxes**.
Do not claim you "can't verify from here" or hand back unverified work — you
have everything needed to run the app, hit the real API, provision real
Platinum sandboxes, drive the real UI in a browser, and assert behavior. Use it.

### Required verification standard — real inputs, real outputs

For every behavior change, assume **100% autonomy** to verify the user-visible
contract before handing the work back. Do not stop at typechecks, unit tests, or
mocked internals when a real surface exists.

- **API changes:** exercise the actual HTTP route with real request payloads
  (`curl`, `bun fetch`, or the `ke2e` runner against a running API). Assert the
  status code and exact response fields that prove the behavior. For writes,
  also assert the persisted/read-back state or resulting repo/file output.
- **CLI changes:** run the real CLI command as a process from bash, with the
  same flags and stdin a user or agent would use. Assert exit code, stdout,
  stderr, and any files/API calls/commits it should create. Do not rely only on
  importing command functions.
- **Web changes:** drive the real page with **agent-browser** (the primary
  browser; `agent-browser skills get core` loads its guide). Click/type/toggle
  the actual controls, observe the network request (`agent-browser network`),
  and assert the visible UI state plus the outgoing payload. Record the flow
  (`agent-browser record start`) for the PR's demo video. Screenshots and video
  are evidence, but assertions on DOM and network data are required.
- **Cross-surface features:** verify each exposed surface independently. If the
  same feature ships on API + CLI + web + mobile, each gets its own black-box
  assertion for the inputs users can make and the outputs they receive.
- **Default/negative paths count:** when changing defaults or removing implicit
  behavior, assert both the new default and the explicit opt-in/alternate path.
- **No silent gaps:** if a surface cannot be fully exercised in the current
  turn, say exactly which input/output remains unverified and why. Otherwise
  keep going until the real surface is verified.
- **Final response format:** follow the **How to
  communicate** standard in [ownership](../../contributing/references/ownership.md).
  Include exactly what changed, what was verified (with the command + output),
  what remains unverified or risky, and what the user should test next. Do not
  bury the actionable testing path in a paragraph.
