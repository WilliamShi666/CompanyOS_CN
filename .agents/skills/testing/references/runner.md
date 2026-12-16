# Test commands, CI and product flows

## One local testing system

- `pnpm test` is the only repository-level test command. It runs local REST and
  CLI flows, SDK tests, PostgreSQL-backed suites (`db-suites`), runner unit
  tests, route coverage, and worktree tests concurrently.
- `pnpm test -- --id ACC-4` runs one flow. `--domain access` runs one domain.
- `pnpm test -- --sdk-only` runs only `packages/sdk` tests.
- `pnpm test -- --db-only [path-filter]` runs only the PostgreSQL-backed suites
  (`integration-*.test.ts`, `*.integration.test.ts`, `tests/migration`), each
  file against its own fresh migrated database. A skipped DB suite fails.
- `pnpm test -- --browser-only` runs Playwright browser journeys. It starts the
  deterministic local stack.
- Browser runs use two Playwright workers, locally and in each CI shard.
- `pnpm test -- --packages-only` runs every app/package test and publish check.
- `pnpm test -- --full` adds browser journeys and every app/package test. It
  starts the deterministic local stack.
- `pnpm test -- --target-smoke` verifies the deployed staging API and gateway
  SHA, then runs the tagged Playwright staging smoke. Release CI supplies the
  staging credentials and `RELEASE_SOURCE_SHA`.
- `pnpm test -- --target-full` verifies the same deployed SHA, then runs every
  configured staging REST, CLI, and Playwright journey. The production release
  gate uses this command and fails on any excluded API flow.
- Browser and full modes reuse only a running API that proves the deterministic
  test profile. Stop an ordinary development stack before either command.
- Every root run writes lane and total timings to
  `tests/test-results/local/benchmark-<timestamp>.json`.
- Before merging into `dev`, run T0 and the tests that cover your change (see the
  [verification policy](verification.md)). On a Mac, suite-wide modes exit `2`.
- Every Linux CI job runs on a free GitHub-hosted runner (`ubuntu-24.04`,
  `ubuntu-24.04-arm`, `ubuntu-22.04`; 4 vCPU / 16 GB on this public repo) through
  `runs-on: ${{ vars.CI_RUNNER_<tier> || '<label>' }}`. Setting a
  `CI_RUNNER_<tier>` repository variable moves that tier to another pool
  without a PR. Never default a job to a paid runner. This avoids unnecessary
  charges for minutes available on the free tier.
  `tests/unit/image-build-speed-workflow.test.ts`
  enforces the free default.
- `.github/workflows/tests.yml` holds the seven contract lanes — `core-flows`,
  `core-db`, `packages-api`, `packages-cli`, `packages-kortixd`,
  `packages-publish`, `packages-rest` — one runner each (`CI_RUNNER_L`).
  `core-*` split the core run (`--core-group=flows|db`); `packages-*` are
  slices of package quality (`--packages-only --package-group=<g>`).
  `publish` builds, packs and install-tests the npm packages; `rest` runs the
  repo-wide checks and the tests of every other package. The concurrency
  settings in `tests/bin/package-quality.ts` must not be raised. Each lane is
  the unchanged root command at the exact requested SHA. Do not add CI-only
  test logic.
- The contract lanes run nightly on `dev`, once when a person adds the `test`
  label to a pull request into `dev`, on dispatch, and inside the release
  suite (`tests-release.yml` calls `tests.yml`). A push to `dev` and the pull
  request into `staging` run nothing. A red nightly run comments the failing
  lanes and suspect commits on the commit, once per new set of failing lanes.
- The release suite (`tests-release.yml`, on the release PR into `prod`) runs
  the contract lanes, the deployed API smoke (the flows tagged `deployed`, one
  or two per deployment seam) and the browser journeys against deployed
  staging, in parallel. `full suite + quality gates` requires all of them and
  every other check on the release commit. A browser spec exists only for a
  money-path journey (sign-in, onboarding, session load and streaming, desktop
  parity, billing, connectors, invites); everything else is a REST flow or
  nothing. CI records a video of every browser journey in the run's
  `tests-release-browser-shard-N` artifact. A failed release-suite run reruns
  its failed jobs once by itself (`rerun-failed-once.yml`): a job that passes
  on the rerun is a flake to fix or delete.
- `tests/unit/sandbox-workflow.test.ts` allows only `tests.yml` and
  `deploy-preview.yml` to trigger on pull requests into `dev`. It pins the
  full test and preview lanes to their label-added events. The isolated
  authorization HTTP fixture is the only check on normal PR updates.
- The deployed half of the release suite (`--target-api-full`,
  `--target-browser-full`) waits up to 15 min for staging to serve
  `RELEASE_SOURCE_SHA`, then fails when any `deployed` flow is excluded or any
  configured Playwright journey fails.
- The `preview` label is not part of the development flow. Adding it deploys a
  Platinum self-host environment for the PR (~7 min), once, and runs no tests.
  A push does not redeploy. Only `gh workflow run deploy-preview.yml -f
  pr_number=<N>` runs `--target-full` against a preview (40–80 min). Its mechanics are
  in the **contributing** skill (`references/preview-environments.md`). Run a
  preview of your change on your worktree's local stack by default.

## Product flow source of truth

- `tests/spec/end-to-end.md` contains the natural-language contract and stable
  flow IDs.
- `tests/src/flows/*.flow.ts` implements the contracts through HTTP and real CLI
  processes. Do not import API handlers.
- Write each `ctx.step()` as a complete action and observable result. Cover
  setup, authentication, action, read-back proof, negative paths, and cleanup.
- Keep every flow's `meta.routes` synchronized with
  `tests/spec/routes.generated.json`. Regenerate the manifest with
  `bun run apps/api/scripts/dump-routes.ts` after route changes.
- The local profile uses local Supabase, PostgreSQL, API, gateway, and bare Git
  repositories. It excludes Stripe, cloud sandboxes, managed GitHub repositories,
  and external email delivery explicitly.
- Use Playwright only for browser-visible behavior. API-only assertions belong
  in REST flows. SDK tests remain in `packages/sdk`.
- Do not add another cross-cutting test harness, Makefile lane, contract suite,
  Testcontainers suite, load suite, mutation suite, visual suite, accessibility
  suite, or ad hoc smoke script under `tests/`.
- Read `tests/README.md` and the repository `testing` skill before changing the
  test system.
