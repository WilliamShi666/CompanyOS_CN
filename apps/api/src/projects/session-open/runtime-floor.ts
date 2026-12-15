/**
 * The session-open hold for a box below the runtime floor (`runtime-floor-policy.ts`):
 * read the box's own health, then serve it, hold it while it installs the
 * current daemon, stop its old daemon, or refuse it with the reason.
 *
 * Runs on every open of a provider-running box whose daemon answered. On a box
 * at the floor it costs nothing: the readiness phase already read its
 * capabilities. It writes the box's `runtimeFloor` stamp once per box, and the
 * delivery fast path (`awakeDeliveryTarget`) serves only stamped boxes, so a
 * message cannot reach an old daemon while its open is held.
 */
import type { SessionStartResult } from '@kortix/api-contract';
import { sessionSandboxes } from '@kortix/db';
import { isRecord } from '@kortix/shared/guards';
import { and, eq, sql } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { getProvider, type ProviderName } from '../../platform/providers';
import { db } from '../../shared/db';
import { trackDetached } from '../../shared/drain';
import { sandboxRuntimeEndpoint } from '../runtime-session-mapping';
import { sessionRuntimeFetch } from '../session-lifecycle/runtime-fetch';
import { RUNNING_SANDBOX_STATUSES, storedSandboxTurns } from '../session-turn-ledger';
import {
  claimRuntimeFloorRefusalLog,
  capabilitiesServeRuntimeFloor,
  currentBelowSpell,
  decideRuntimeFloor,
  decideRuntimeFloorWhileBooting,
  healthServesRuntimeFloor,
  readRuntimeFloorRecord,
  RUNTIME_FLOOR_METADATA_KEY,
  RUNTIME_FLOOR_FIRST_TURN_STAGE_BUDGET_MS,
  RUNTIME_FLOOR_RESTART_METADATA_KEY,
  RUNTIME_FLOOR_STAGE_BUDGET_MS,
  RUNTIME_FLOOR_STAMP_VERSION,
  runtimeFloorRestartCommand,
  runtimeFloorRestartCutoff,
  type RuntimeFloorBelow,
  type RuntimeFloorRecord,
  type RuntimeFloorRefusal,
} from './runtime-floor-policy';
import type { OpenSessionArgs, OpenSessionRow } from './session-open-context';
import { serializeSandboxRow, sessionRuntimeUrlPath } from './stopped-wake-result';

const HEALTH_TIMEOUT_MS = 8_000;
const RESTART_EXEC_TIMEOUT_MS = 20_000;
const INITIAL_TURN_FLOOR_POLL_MS = 5_000;
const INITIAL_TURN_FLOOR_WATCH_MAX_MS = RUNTIME_FLOOR_FIRST_TURN_STAGE_BUDGET_MS;

/**
 * Answers `null` when the open continues: the box serves the floor, its health
 * could not be read (the readiness probe answered moments earlier, and a flaky
 * second probe must not hold a session), or it boots outside a spell below the
 * floor. Otherwise the answer to return.
 */
export async function holdBelowRuntimeFloor(
  args: OpenSessionArgs,
  row: OpenSessionRow,
  externalId: string,
  capabilities: string[] | null,
  booting: boolean,
): Promise<SessionStartResult | null> {
  const record = readRuntimeFloorRecord(row.metadata as Record<string, unknown> | null);
  const stageBudgetMs = args.runtimeFloorStageBudgetMs ?? RUNTIME_FLOOR_STAGE_BUDGET_MS;
  if (booting) {
    const nowMs = Date.now();
    const whileBooting = decideRuntimeFloorWhileBooting(record, externalId, nowMs);
    if (whileBooting.action === 'none') return null;
    if (whileBooting.action === 'refuse')
      return refuse(args, row, externalId, whileBooting.why, currentBelowSpell(record, externalId, nowMs),
        claimRuntimeFloorRefusalLog(externalId, whileBooting.why, nowMs));
    // The harness has no root yet when the floor held its first turn, so the
    // open says "booting" even though the daemon answers health. Judge an
    // answering daemon: one that already staged the current build is stopped
    // now instead of waiting for its own uptime-gated self-swap.
    const health = await readHealth(externalId, args.loaded.userId);
    if (health && healthServesRuntimeFloor(health)) {
      await stampServing(row.sandboxId, record, externalId);
      return null;
    }
    if (health) {
      const decision = decideRuntimeFloor({
        health,
        spell: whileBooting.spell,
        turnHeld: sessionHoldsAcceptedTurn(row),
        canExec: providerCanExec(row.provider),
        nowMs,
        stageBudgetMs,
      });
      if (decision.action === 'restart') {
        logger.info('[runtime-floor] box below the runtime floor', {
          session_id: row.sessionId,
          sandbox_id: row.sandboxId,
          external_id: externalId,
          decision: decision.action,
          why: null,
          below_since: whileBooting.spell.since,
        });
        await writeRecord(row.sandboxId, { below: storedSpell(whileBooting.spell) });
        if (await claimRestart(row.sandboxId, externalId, nowMs)) {
          await stopOldDaemon(row, externalId);
        }
        return holdingAnswer(args, row, externalId);
      }
      if (decision.action === 'refuse')
        return refuse(args, row, externalId, decision.why, whileBooting.spell,
          claimRuntimeFloorRefusalLog(externalId, decision.why, nowMs));
    }
    await writeRecord(row.sandboxId, { below: storedSpell(whileBooting.spell) });
    return holdingAnswer(args, row, externalId);
  }
  if (capabilitiesServeRuntimeFloor(capabilities)) {
    await stampServing(row.sandboxId, record, externalId);
    return null;
  }

  const health = await readHealth(externalId, args.loaded.userId);
  if (!health) {
    logger.warn('[runtime-floor] no health to judge the box by; serving it unstamped', {
      sandbox_id: row.sandboxId,
      external_id: externalId,
    });
    return null;
  }
  if (healthServesRuntimeFloor(health)) {
    await stampServing(row.sandboxId, record, externalId);
    return null;
  }

  const nowMs = Date.now();
  const spell = currentBelowSpell(record, externalId, nowMs);
  const decision = decideRuntimeFloor({
    health,
    spell,
    turnHeld: sessionHoldsAcceptedTurn(row),
    canExec: providerCanExec(row.provider),
    nowMs,
    stageBudgetMs,
  });
  // A box that cannot reach the floor refuses on every open of its session
  // (prod 2026-11-07: retry bursts every ~10 min for days). One naming of the
  // refusal per box+reason in the log window; the spell record still moves.
  const logRefusal = decision.action !== 'refuse' || claimRuntimeFloorRefusalLog(externalId, decision.why, nowMs);
  if (logRefusal && (decision.action !== 'wait' || spell.since === spell.seenAt)) logger.info('[runtime-floor] box below the runtime floor', {
    session_id: row.sessionId,
    sandbox_id: row.sandboxId,
    external_id: externalId,
    decision: decision.action,
    why: 'why' in decision ? decision.why : null,
    below_since: spell.since,
  });

  switch (decision.action) {
    case 'serve':
      await stampServing(row.sandboxId, record, externalId);
      return null;
    case 'wait':
      await writeRecord(row.sandboxId, { below: storedSpell(spell) });
      return holdingAnswer(args, row, externalId);
    case 'restart':
      await writeRecord(row.sandboxId, { below: storedSpell(spell) });
      if (await claimRestart(row.sandboxId, externalId, nowMs)) {
        await stopOldDaemon(row, externalId);
      }
      return holdingAnswer(args, row, externalId);
    case 'refuse':
      return refuse(args, row, externalId, decision.why, spell, logRefusal);
  }
}

const REFUSAL_EVIDENCE: Record<RuntimeFloorRefusal, string> = {
  pinned: 'the box rolled a runtime update back and turned updates off',
  no_exec: 'the box provider cannot run the update command',
  not_staged: 'the box did not download the current runtime',
  restart_did_not_land: 'the box did not start the current runtime after a restart',
};

/**
 * The box cannot reach the floor. Refuse the open with the reason. The box is
 * left running as it is: its identity is immutable and it may hold
 * uncommitted work. `nameIt`: the refusal was claimed in the log window
 * (the caller's info line already carries it); repeats stay silent.
 */
async function refuse(
  args: OpenSessionArgs,
  row: OpenSessionRow,
  externalId: string,
  why: RuntimeFloorRefusal,
  spell: RuntimeFloorBelow,
  nameIt: boolean,
): Promise<SessionStartResult> {
  // The spell replaces the record, so the box loses any `current` stamp: the
  // delivery fast path must not reach a daemon this open refused.
  await writeRecord(row.sandboxId, { below: storedSpell(spell) });
  if (nameIt) logger.warn('[runtime-floor] refusing a box that cannot reach the runtime floor', {
    session_id: row.sessionId,
    sandbox_id: row.sandboxId,
    external_id: externalId,
    why,
  });
  return {
    stage: 'failed',
    agent_name: args.visible.row.agentName ?? 'default',
    retriable: false,
    sandbox: serializeSandboxRow(row),
    runtime_session_id: null,
    runtime_url: sessionRuntimeUrlPath(externalId),
    reason: 'runtime_below_floor',
    failure: {
      category: 'sandbox-provider',
      message:
        "This session's computer runs an old version of the Kortix runtime and cannot update to the current one. The conversation stays readable. Start a new session to continue the work.",
      retryable: false,
      evidence: {
        check: `runtime_below_floor:${why}: ${REFUSAL_EVIDENCE[why]}`,
        observed_at: new Date().toISOString(),
        error: null,
        attempts: 0,
        next_retry_at: null,
      },
    },
  };
}

function holdingAnswer(args: OpenSessionArgs, row: OpenSessionRow, externalId: string): SessionStartResult {
  return {
    stage: 'starting',
    agent_name: args.visible.row.agentName ?? 'default',
    retriable: true,
    sandbox: serializeSandboxRow(row),
    runtime_session_id: null,
    runtime_url: sessionRuntimeUrlPath(externalId),
    reason: 'runtime_updating',
  };
}

/** `/kortix/health?turn=1`, read fresh: the box's daemon changes during the hold. */
async function readHealth(externalId: string, userId: string | undefined): Promise<Record<string, unknown> | null> {
  try {
    const endpoint = await sandboxRuntimeEndpoint(externalId, userId);
    if (!endpoint) return null;
    const res = await sessionRuntimeFetch(endpoint, 'GET', '/kortix/health?turn=1', {}, HEALTH_TIMEOUT_MS);
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    const body: unknown = await res.json().catch(() => null);
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

function providerCanExec(provider: string): boolean {
  try {
    return typeof getProvider(provider as ProviderName).exec === 'function';
  } catch {
    return false;
  }
}

/**
 * Does this box hold a turn its daemon accepted? A `delivering` turn alone is
 * not proof of a running turn: a new session's first prompt is `delivering`
 * from create, and the floor withholds it from an old daemon. The daemon's own
 * `/kortix/health?turn=1` `turn_in_flight` still vetoes a restart under a
 * running turn.
 */
function sessionHoldsAcceptedTurn(row: { status: string; metadata: unknown }): boolean {
  if (!RUNNING_SANDBOX_STATUSES.has(row.status)) return false;
  return metadataHoldsAcceptedTurn(row.metadata as Record<string, unknown> | null);
}

function metadataHoldsAcceptedTurn(metadata: Record<string, unknown> | null | undefined): boolean {
  return storedSandboxTurns(metadata).some((turn) => turn.state === 'active');
}

async function stampServing(sandboxId: string, record: RuntimeFloorRecord, externalId: string): Promise<void> {
  if (record.current?.externalId === externalId && !record.below) return;
  await writeRecord(sandboxId, { current: currentStamp(externalId) }).catch((err) =>
    logger.warn('[runtime-floor] could not stamp the box as current', {
      sandbox_id: sandboxId,
      err: err instanceof Error ? err.message : String(err),
    }),
  );
}

/**
 * The delivery fast path's stamp for a box no open has judged since it booted.
 * A box's first open runs while it boots and returns before the stamp, and a
 * session that no client polls (a subagent's child, a CLI, a trigger or a
 * channel session) gets no second open until its first turn ends. Without
 * this, every message into that first turn waited for the whole turn. Same
 * rule as an open of a running box: its own health lists every floor
 * capability. A box below the floor stays unstamped and takes the open path.
 */
export async function stampIfBoxServesRuntimeFloor(
  sandboxId: string,
  externalId: string,
  metadata: Record<string, unknown> | null,
): Promise<boolean> {
  if (readRuntimeFloorRecord(metadata).below?.externalId === externalId) return false;
  const health = await readHealth(externalId, undefined);
  if (!health || !healthServesRuntimeFloor(health)) return false;
  try {
    await writeRecord(sandboxId, { current: currentStamp(externalId) });
    return true;
  } catch (err) {
    logger.warn('[runtime-floor] could not stamp the box as current', {
      sandbox_id: sandboxId,
      err: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * The gate every first turn passes before the daemon receives a prompt.
 *
 * A new session's daemon claims its first turn at boot, before any open has
 * judged the box. So the claim reads `/kortix/health` fresh instead of trusting
 * an earlier capability list: a cached template daemon lists `runtime.log.v1`
 * but cannot authenticate an external harness's first turn.
 *
 * A held first turn has no client open to retry the floor check. When the
 * daemon is already staged, this stops it now. When it is still downloading
 * the current build, a bounded detached watch stops it as soon as it stages.
 * The supervisor starts the current daemon, which claims the turn again.
 *
 * Returns false only when the readable health is below the floor. The caller
 * then answers `initial_turn: null` without releasing a boot hold or consuming
 * an inbox row. An unreadable health stays fail-open, matching an open's
 * second probe: the daemon is answering the API that just received its claim.
 */
export async function allowInitialTurnAtRuntimeFloor(input: {
  sandboxId: string;
  externalId: string;
  metadata: Record<string, unknown> | null;
  nowMs?: number;
  /** The box's restart target. Omitted only by callers that judge the gate without recovery. */
  restart?: { sessionId: string; provider: string };
  /** Test seams for the detached watch. */
  watch?: InitialTurnFloorWatchOptions;
  scheduleWatch?: (work: Promise<void>) => void;
}): Promise<boolean> {
  const health = await readHealth(input.externalId, undefined);
  if (!health) {
    logger.warn('[runtime-floor] no health to judge the first turn; allowing it unstamped', {
      sandbox_id: input.sandboxId,
      external_id: input.externalId,
    });
    return true;
  }
  const record = readRuntimeFloorRecord(input.metadata);
  if (healthServesRuntimeFloor(health)) {
    await stampServing(input.sandboxId, record, input.externalId);
    return true;
  }
  const nowMs = input.nowMs ?? Date.now();
  const spell = currentBelowSpell(record, input.externalId, nowMs);
  const canExec = input.restart ? providerCanExec(input.restart.provider) : false;
  const decision = decideRuntimeFloor({
    health,
    spell,
    turnHeld: metadataHoldsAcceptedTurn(input.metadata),
    canExec,
    nowMs,
    stageBudgetMs: input.restart
      ? RUNTIME_FLOOR_FIRST_TURN_STAGE_BUDGET_MS
      : RUNTIME_FLOOR_STAGE_BUDGET_MS,
  });
  await writeRecord(input.sandboxId, { below: storedSpell(spell) }).catch((err) =>
    logger.warn('[runtime-floor] could not store the first-turn hold', {
      sandbox_id: input.sandboxId,
      external_id: input.externalId,
      err: err instanceof Error ? err.message : String(err),
    }),
  );
  if (input.restart && decision.action === 'restart') {
    logger.info('[runtime-floor] box below the runtime floor', {
      session_id: input.restart.sessionId,
      sandbox_id: input.sandboxId,
      external_id: input.externalId,
      decision: decision.action,
      why: null,
      below_since: spell.since,
    });
    if (await claimRestart(input.sandboxId, input.externalId, nowMs)) {
      await stopOldDaemon(
        { sandboxId: input.sandboxId, sessionId: input.restart.sessionId, provider: input.restart.provider },
        input.externalId,
      );
    }
  } else if (input.restart && decision.action === 'wait' && decision.why === 'staging') {
    const schedule = input.scheduleWatch ?? trackDetached;
    schedule(
      watchInitialTurnRuntimeFloor({
        sandboxId: input.sandboxId,
        externalId: input.externalId,
        below: storedSpell(spell),
        ...(input.watch ? { watch: input.watch } : {}),
      }),
    );
  }
  logger.info('[runtime-floor] holding the first turn: box below the runtime floor', {
    sandbox_id: input.sandboxId,
    external_id: input.externalId,
    below_since: spell.since,
    decision: decision.action,
    why: 'why' in decision ? decision.why : null,
  });
  return false;
}

export interface InitialTurnFloorWatchOptions {
  /** Test seam: how often to re-read the box's health while it stages. */
  pollIntervalMs?: number;
  /** Test seam: total watch lifetime. */
  maxMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface InitialTurnFloorWatchRow {
  sandboxId: string;
  sessionId: string;
  provider: string;
  externalId: string | null;
  status: string;
  metadata: unknown;
}

// replica-local: deduplicates watches on one API replica; the restart claim
// is a cross-replica CAS, so duplicate watches on other replicas are safe.
const initialTurnFloorWatches = new Map<string, Promise<void>>();

/**
 * Follow a first-turn box that was below the floor before it staged the current
 * daemon. A no-client session (subagent, CLI, trigger, channel) never calls
 * `/start`, and the old daemon claims only once. Without this watch, the held
 * first turn waits for the daemon's own uptime-gated self-swap.
 *
 * The watch stops on the floor, on a refusal, or when the sandbox changes. The
 * restart claim is a cross-replica CAS, so a concurrent open cannot stop the
 * same daemon twice.
 */
export async function watchInitialTurnRuntimeFloor(input: {
  sandboxId: string;
  externalId: string;
  below?: RuntimeFloorBelow;
  watch?: InitialTurnFloorWatchOptions;
}): Promise<void> {
  const key = `${input.sandboxId}:${input.externalId}`;
  const inFlight = initialTurnFloorWatches.get(key);
  if (inFlight) return inFlight;

  const now = input.watch?.now ?? Date.now;
  const sleep = input.watch?.sleep ?? ((ms: number) => Bun.sleep(ms));
  const pollMs = Math.max(1, input.watch?.pollIntervalMs ?? INITIAL_TURN_FLOOR_POLL_MS);
  const maxMs = Math.max(pollMs, input.watch?.maxMs ?? INITIAL_TURN_FLOOR_WATCH_MAX_MS);
  const deadline = now() + maxMs;

  const work = (async () => {
    for (;;) {
      const remaining = deadline - now();
      if (remaining <= 0) break;
      await sleep(Math.min(pollMs, remaining));
      const nowMs = now();
      if (nowMs >= deadline) break;

      let row: InitialTurnFloorWatchRow | null;
      try {
        const [read] = await db
          .select({
            sandboxId: sessionSandboxes.sandboxId,
            sessionId: sessionSandboxes.sessionId,
            provider: sessionSandboxes.provider,
            externalId: sessionSandboxes.externalId,
            status: sessionSandboxes.status,
            metadata: sessionSandboxes.metadata,
          })
          .from(sessionSandboxes)
          .where(eq(sessionSandboxes.sandboxId, input.sandboxId))
          .limit(1);
        row = read ?? null;
      } catch (err) {
        logger.warn('[runtime-floor] could not read the box during the first-turn floor watch', {
          sandbox_id: input.sandboxId,
          external_id: input.externalId,
          err: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      if (!row || !RUNNING_SANDBOX_STATUSES.has(row.status) || row.externalId !== input.externalId) {
        return;
      }
      if (sessionHoldsAcceptedTurn(row)) return;

      const health = await readHealth(input.externalId, undefined);
      if (!health) continue;
      const record = readRuntimeFloorRecord(row.metadata as Record<string, unknown> | null);
      if (healthServesRuntimeFloor(health)) {
        await stampServing(row.sandboxId, record, input.externalId);
        return;
      }
      if (input.below && record.below?.externalId !== input.externalId) {
        record.below = input.below;
      }
      const spell = currentBelowSpell(record, input.externalId, nowMs);
      const decision = decideRuntimeFloor({
        health,
        spell,
        turnHeld: false,
        canExec: providerCanExec(row.provider),
        nowMs,
        stageBudgetMs: maxMs,
      });
      if (decision.action === 'refuse') {
        logger.warn('[runtime-floor] the first turn cannot reach the runtime floor', {
          session_id: row.sessionId,
          sandbox_id: row.sandboxId,
          external_id: input.externalId,
          why: decision.why,
        });
        return;
      }
      if (decision.action === 'restart') {
        const watchRow = row;
        logger.info('[runtime-floor] box below the runtime floor', {
          session_id: watchRow.sessionId,
          sandbox_id: watchRow.sandboxId,
          external_id: input.externalId,
          decision: decision.action,
          why: null,
          below_since: spell.since,
        });
        await writeRecord(watchRow.sandboxId, { below: storedSpell(spell) }).catch((err) =>
          logger.warn('[runtime-floor] could not store the first-turn hold', {
            sandbox_id: watchRow.sandboxId,
            external_id: input.externalId,
            err: err instanceof Error ? err.message : String(err),
          }),
        );
        if (await claimRestart(watchRow.sandboxId, input.externalId, nowMs)) {
          await stopOldDaemon(watchRow, input.externalId);
        }
        return;
      }
    }
    logger.warn('[runtime-floor] the first-turn floor watch expired', {
      sandbox_id: input.sandboxId,
      external_id: input.externalId,
    });
  })().finally(() => {
    initialTurnFloorWatches.delete(key);
  });
  initialTurnFloorWatches.set(key, work);
  return work;
}

/** The `current` stamp for a box that just proved every floor capability. */
function currentStamp(externalId: string): NonNullable<RuntimeFloorRecord['current']> {
  return { externalId, at: new Date().toISOString(), version: RUNTIME_FLOOR_STAMP_VERSION };
}

/** Replaces the whole record: a box below the floor loses its `current` stamp. */
async function writeRecord(sandboxId: string, record: RuntimeFloorRecord): Promise<void> {
  await db
    .update(sessionSandboxes)
    .set({ metadata: mergedMetadata(record) })
    .where(eq(sessionSandboxes.sandboxId, sandboxId));
}

function mergedMetadata(record: RuntimeFloorRecord) {
  return sql`coalesce(${sessionSandboxes.metadata}, '{}'::jsonb) || ${JSON.stringify({ [RUNTIME_FLOOR_METADATA_KEY]: record })}::jsonb`;
}

/** The spell as stored: its stop lives under its own key. */
function storedSpell(spell: RuntimeFloorBelow): RuntimeFloorBelow {
  return { externalId: spell.externalId, since: spell.since, seenAt: spell.seenAt };
}

/**
 * One stop per box per `RUNTIME_FLOOR_SPELL_GAP_MS`, across every replica and
 * every poll: the row is updated only when it records no stop of this box since
 * the cutoff. Two fast exits in a row make the box's supervisor roll back and
 * pin updates off.
 */
async function claimRestart(sandboxId: string, externalId: string, nowMs: number): Promise<boolean> {
  const last = sql`${sessionSandboxes.metadata}->${RUNTIME_FLOOR_RESTART_METADATA_KEY}`;
  const stop = { [RUNTIME_FLOOR_RESTART_METADATA_KEY]: { externalId, at: new Date(nowMs).toISOString() } };
  const [won] = await db
    .update(sessionSandboxes)
    .set({ metadata: sql`coalesce(${sessionSandboxes.metadata}, '{}'::jsonb) || ${JSON.stringify(stop)}::jsonb` })
    .where(
      and(
        eq(sessionSandboxes.sandboxId, sandboxId),
        sql`NOT (
          coalesce(${last}->>'externalId', '') = ${externalId}
          AND coalesce(${last}->>'at', '') > ${runtimeFloorRestartCutoff(nowMs)}
        )`,
      ),
    )
    .returning({ sandboxId: sessionSandboxes.sandboxId });
  return Boolean(won);
}

interface RuntimeFloorStopTarget {
  sessionId: string;
  sandboxId: string;
  provider: string;
}

async function stopOldDaemon(row: RuntimeFloorStopTarget, externalId: string): Promise<void> {
  try {
    const provider = getProvider(row.provider as ProviderName);
    if (!provider.exec) throw new Error(`provider ${row.provider} has no exec channel`);
    const result = await provider.exec(externalId, runtimeFloorRestartCommand(), { timeoutMs: RESTART_EXEC_TIMEOUT_MS });
    logger.info('[runtime-floor] stopped the old daemon; the supervisor starts the staged one', {
      session_id: row.sessionId,
      sandbox_id: row.sandboxId,
      external_id: externalId,
      exit_code: result.exitCode,
      stdout: result.stdout.trim().slice(0, 200),
    });
  } catch (err) {
    // The spell keeps its stop: the restart budget then refuses the box
    // instead of stopping it again.
    logger.warn('[runtime-floor] could not stop the old daemon', {
      session_id: row.sessionId,
      sandbox_id: row.sandboxId,
      external_id: externalId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}
