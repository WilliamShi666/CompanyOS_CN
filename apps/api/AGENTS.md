# API development

## API lint gate

- `pnpm --filter kortix-api lint` runs in the `Tests` packages lane. Its rules
  are in `apps/api/eslint.config.mjs`: layered imports, no Drizzle in route
  files, no `(c: any)`, no `process.env` outside `config.ts`, no
  `console.*`, a `replica-local:` comment on every empty module-level
  `Map`/`Set`, and no import into `projects/` from outside it except
  `projects/index.ts` or `projects/surface.ts`. Background timers are guarded by
  `apps/api/src/__tests__/unit-worker-scope-wiring.test.ts` instead, and the
  worker's import graph by `unit-worker-entry-imports.test.ts`.

## API code conventions (`apps/api/src`)

- **Routes register explicitly.** A route module exports
  `register<Name>Routes()`. The module that mounts the router calls it right
  before `app.route()` (`app.ts`, `accounts/index.ts`, `router/index.ts`).
  Never register at import time. Call order is dispatch order.
- **No service imports a route module.** Shared logic lives in a service file
  next to the routes (for example `projects/session-open/`).
- **Services take an `Actor`, never a Hono `Context`.** The route reads the
  request through `middleware/` and `http-*.ts` helpers, builds the actor
  (`middleware/actor.ts`, memoized per request), and calls the service with
  plain values. Parse `Authorization: Bearer` with `shared/bearer-token.ts`.
- **Scheduled jobs never run on the autoscaled web servers.** A scheduled job
  is one file in `worker/jobs/<name>.ts`, listed in the registry
  `worker/jobs/index.ts`. It runs only on the process holding the leader
  lease: in production the worker service (`src/worker.ts`, one ECS task, no
  load balancer). Web servers run `src/index.ts` with
  `KORTIX_PROCESS_ROLE=web` and never join the election. Self-host, local dev
  and previews run one process with the default role `all`. The job file owns
  its timer, start/stop and `runWorkerTick` call; the tick stays an exported
  service function in its domain. A job imports no route and no middleware
  (`unit-worker-entry-imports.test.ts`).
- **A loop every web process must run lives in `replica/<name>.ts`** (message
  delivery, the job queue, event polls, the tunnel, caches). Add it to
  `PER_PROCESS` or `NOT_WORKERS` in `unit-worker-scope-wiring.test.ts` with
  the reason one process cannot run it. `bootstrap.ts` imports every
  per-process loop from `replica/` and no job.
- **`iam/` reads the membership, group and role tables.** Use the read models
  in `iam/membership-read.ts`, `iam/group-read.ts` and `iam/role-read.ts`.
- **No function longer than 300 lines.** Split long functions into named steps.
- **SQL trace:** `KORTIX_SQL_TRACE=<file>` appends every pool statement to the
  file. Diff two traces to prove a refactor runs the same SQL.
- `apps/api/eslint-suppressions.json` holds the violations that existed when
  each rule was added. A new violation fails. A fixed one fails until you run
  `pnpm --filter kortix-api lint:prune` and commit the smaller file. Never
  absorb a new violation with `--suppress-all`.
