## Architecture: `@kortix/sdk` is the source of truth

Read [host and runtime rules](../../../../.agents/skills/sdk/references/host-architecture.md)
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

Read [API rules](../../../../apps/api/AGENTS.md) before changing API code. They cover
route registration, service boundaries, workers, IAM, SQL tracing and lint.

### Frontend design standard

Before UI work, read [frontend checks and design references](../../../../.agents/skills/kortix-design-system/references/frontend.md).
Follow its surface-specific skill table, including managed design instructions
for app builders. For web, use [web rules](../../../../apps/web/AGENTS.md), **kortix-brand**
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
