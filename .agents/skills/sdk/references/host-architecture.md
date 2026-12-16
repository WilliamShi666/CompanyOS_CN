# Hosts and the session runtime

## Architecture: `@kortix/sdk` is the source of truth

`@kortix/sdk` is the **single source of truth** for everything that talks to the
Kortix backend — projects, accounts, sessions, files, secrets, triggers, the
session runtime, the runtime REST client, SSE streaming, model state,
and auth-token plumbing. The apps
(`apps/web`, `apps/white-label/*`, `apps/mobile`) are **thin consumers**. Treat
these as standing rules whenever you touch the data/runtime layer:

> **Editing `packages/sdk` itself? Load the **sdk** skill (the rules) first.** It is a
> **published npm package** with its own hard rules that have no analogue
> elsewhere in this repo: **TDD is mandatory** (failing test first, run it, watch
> it fail, then implement — and every turn ends with the gates run, the real
> output pasted, and an explicit shippable YES/NO/NOT YET); exported names
> (including *types*) are a public API contract and renaming one is a breaking
> change; the `version` field is inert and must never be bumped by hand; adding
> an export requires three synchronized edits; and the framework-free core is
> enforced by a static import-graph tripwire.

- **Logic lives in the SDK, never in a host.** No raw `fetch` to the Kortix API,
  no `@opencode-ai/sdk` imports, no transport / runtime / data-state code written
  in app code. New data or runtime behavior is added to the SDK and exposed
  through its public surface — not hand-rolled or duplicated in a host. If you
  need something the SDK doesn't expose, add it to the SDK.
- **One client per host.** Create it once via `createKortix({ backendUrl,
  getToken })` and read everything through `@kortix/sdk` + `@kortix/sdk/react`.
  Auth is just `getToken` — an API key / PAT for programmatic use, or a Supabase
  JWT for the logged-in web app. Hosts never instantiate a second client.
- **A whole session is one hook.** `useSession(projectId, sessionId)` owns the
  entire runtime lifecycle — `/start`, the sandbox switch, the live SSE stream,
  readiness seeding, immutable runtime identity, the native conversation id,
  and message sync. Hosts don't
  hand-roll the mount, drive a server-store "switch", or mount a separate event
  provider.
- **Session-scoped + provider-agnostic.** The public API is session-scoped
  (`kortix.session(pid, sid).health() / .previewUrl() / .restart() / …`).
  The sandbox provider and the harness are server-side concerns. Host code
  must not implement a second transport.
- **Build on the Kortix contract, not on OpenCode.** Every session runs pi
  inside kortixd. kortixd has no OpenCode harness (deleted 2026-10-30): a box
  OpenCode booted before the sunset boots pi on its next daemon start and
  restores its session log into pi. There is no `pi_harness` flag, and
  `runtime:` in `kortix.yaml` selects nothing. OpenCode code that remains in
  apps/api, the SDK and the clients serves old transcripts and old daemons and
  carries `@deprecated`: never call it from new code and never add a feature to
  it. pi calls models only through the LLM gateway. Claude subscription
  models (`claude-agent/<id>`) run each model step through the unmodified
  Claude Code program (`apps/kortix-sandbox-agent-server/src/harness/pi/claude/`),
  whose calls go to the gateway's Claude Code passthrough: the gateway adds the
  project's Claude account and no Claude token enters the sandbox. pi serves
  the daemon routes (`/kortix/runtime/*`), the transcript
  (`kortix.transcript.v1`, `packages/api-contract/src/transcript.ts`) and the
  events. New code reads those, never an OpenCode route, type, file or
  process. A feature pi lacks is a capability, not a harness check:
  `GET /kortix/health` lists `capabilities` (`RUNTIME_CAPABILITIES` in
  `packages/api-contract/src/runtime-relay.ts`), and a client gates the
  control with `runtimeSupports`. pi lists `session.subagents`,
  `session.compact`, `session.commands` and `session.steer`. pi does not
  serve rewind, MCP servers, the todo list, shell turns, part edits or
  `session.attach`.
  The harness rules and the pi gap list are in
  `apps/kortix-sandbox-agent-server/src/harness/README.md`.
- **`apps/web` data modules are shims.** Files such as
  `apps/web/src/ui/index.ts`, `apps/web/src/lib/iam-client.ts`, and
  `apps/web/src/hooks/admin/use-*.ts` are thin re-exports
  (`export * from '@kortix/sdk/...'`).
  Keep them as shims; put the real logic in the SDK. When a merge conflict lands
  on one of these, **keep the shim (`--ours`) and port any new host-side logic
  into the SDK** — do not revert to a host-local implementation.
- **Docs are the spec.** The SDK sections of `apps/web/content/docs/developers.mdx` and
  `packages/sdk/README.md` describe the intended surface. Keep them current with
  the SDK, and flag legacy/deprecated surfaces in-doc rather than documenting them
  as current.
