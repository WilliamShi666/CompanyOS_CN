import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';
import { withClient } from '../src/with-client';
import { verifyMigrationChecksum } from './ledger-repair';
import {
  LEDGER_TABLE,
  ledgerExists,
  reorderMigrationsAfter,
  withLedgerLock,
} from './migration-ledger';
import type { MigrationLedgerRow } from './migration-ledger-repair';
import { sha256Hex } from './sha256';

/**
 * Narrow, checksum-guarded compatibility upgrade for the exact 2026-12-16
 * divergence between `custom/dev` (5353d2f775, 11 custom-only migrations) and
 * upstream `origin/dev` (1793581ea5dbe4d51a88965acdf1a1bd2c57fbe7, 30
 * upstream-only migrations).
 *
 * Both branches share 752 immutable historical migrations and diverged across
 * interleaved timestamps between `20261201000100000` and `20261215150345783`.
 * Neither branch's historical files may be renamed or edited.
 *
 * Contract:
 *  - Fresh DBs, canonical prefixes, and already-converged DBs are NO-OPs.
 *  - ONLY an exact clean `custom-dev` ledger (or an exact mid-upgrade retry
 *    of it) acquires the 30 missing upstream migrations and reorders the
 *    101-migration window into canonical order strictly after
 *    `SYNC_WINDOW_PREDECESSOR`.
 *  - ONLY an exact clean `upstream-dev` ledger (or an exact mid-upgrade retry
 *    of it) acquires the 11 missing custom migrations and reorders the
 *    101-migration window into canonical order strictly after
 *    `SYNC_WINDOW_PREDECESSOR`.
 *  - Every divergent file's SHA-256 is verified against
 *    `packages/db/upstream-sync-compat.sha256` before any mutation.
 *  - ANY unknown divergence, pre-existing drift before the window (e.g. entry
 *    672), missing record inside the branch set (e.g. missing
 *    `20261210091853000_decouple_gitops_merge_implies`), duplicate name, or
 *    out-of-order post-window migration FAILS CLOSED with ZERO ledger edits.
 */

export const SYNC_WINDOW_PREDECESSOR =
  '20261130162831188_session_message_reactions_workspace_twin_fk';

export const CUSTOM_SYNC_MIGRATION_FILENAMES = [
  '20261201000100000_project_sessions_harness.sql',
  '20261201000200000_project_sessions_harness_validate.sql',
  '20261201000300000_trace_id_harness_columns.sql',
  '20261201000400000_session_log_search_entries.sql',
  '20261201000500000_session_tasks_failed_summary.sql',
  '20261201000600000_session_tasks_status_validate.sql',
  '20261201000700000_rate_limit_buckets.sql',
  '20261206061242676_add_cn_e2b_sandbox_provider.sql',
  '20261206073040577_add_object_drive_storage.sql',
  '20261210091853000_decouple_gitops_merge_implies.sql',
  '20261215150345783_add_goal_harness.sql',
] as const;

export const UPSTREAM_SYNC_MIGRATION_FILENAMES = [
  '20261207201238772_agent_connector_access.sql',
  '20261210094330822_agent_bots.sql',
  '20261211141048066_agent_bots_workspace_twins.sql',
  '20261211141344100_password_changes.sql',
  '20261211141344200_revoke_login_credentials_on_password_change.sql',
  '20261211141344300_oauth_refresh_tokens_user_live_index.concurrent.ts',
  '20261211145157000_config_object_grants.sql',
  '20261211145158000_config_object_grants_validate.sql',
  '20261211160125000_artifact_edit_user_ids.sql',
  '20261211165526991_tunnel_setup_token_last_used.sql',
  '20261211165535594_tunnel_setup_token_last_used_backfill.concurrent.ts',
  '20261211173254000_agent_chat_tasks.sql',
  '20261211173255000_agent_chat_messages.sql',
  '20261211200734744_artifact_canvas_type.sql',
  '20261211200744000_validate_artifact_canvas_type.sql',
  '20261212132100000_config_general_access.sql',
  '20261212132101000_config_general_access_validate.sql',
  '20261212232227000_sandbox_provider_add_managed_pi.sql',
  '20261213020231671_access_grant_requests.sql',
  '20261213115136425_agent_file_defaults.sql',
  '20261214142935277_session_turns_ended_time.concurrent.ts',
  '20261214170620793_agent_chat_threads.sql',
  '20261214170643000_agent_chat_thread_indexes.concurrent.ts',
  '20261214170644000_validate_agent_chat_threads.sql',
  '20261215072444052_review_waiting_notification_kind.sql',
  '20261215143056719_gateway_logs_project_session_stats.sql',
  '20261215143100000_board_channels.sql',
  '20261215143100100_validate_board_channels.sql',
  '20261215144146446_agent_chat_message_artifacts.sql',
  '20261215144654336_config_tree_one_folder.sql',
] as const;

const toMigrationName = (filename: string): string => filename.replace(/\.(sql|ts)$/, '');

export const CUSTOM_SYNC_MIGRATION_NAMES: readonly string[] =
  CUSTOM_SYNC_MIGRATION_FILENAMES.map(toMigrationName);

export const UPSTREAM_SYNC_MIGRATION_NAMES: readonly string[] =
  UPSTREAM_SYNC_MIGRATION_FILENAMES.map(toMigrationName);

const MANIFEST_PATH = join(import.meta.dir, '..', 'upstream-sync-compat.sha256');
const EXPECTED_FILENAMES = new Set<string>([
  ...CUSTOM_SYNC_MIGRATION_FILENAMES,
  ...UPSTREAM_SYNC_MIGRATION_FILENAMES,
]);

export interface PinnedMigrationArtifact {
  filename: string;
  name: string;
  sha256: string;
}

let cachedManifest: readonly PinnedMigrationArtifact[] | null = null;

/**
 * Parses and validates the single-source-of-truth SHA-256 manifest
 * (`packages/db/upstream-sync-compat.sha256`). Fails closed if the manifest is
 * missing, malformed, or does not match the exact 41 pinned filenames.
 */
export function loadUpstreamSyncCompatChecksums(
  manifestPath = MANIFEST_PATH,
): readonly PinnedMigrationArtifact[] {
  if (manifestPath === MANIFEST_PATH && cachedManifest) return cachedManifest;

  const raw = readFileSync(manifestPath, 'utf8');
  const artifacts: PinnedMigrationArtifact[] = [];
  const seen = new Set<string>();

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = /^([0-9a-f]{64})  packages\/db\/migrations\/([^\s/]+)$/.exec(trimmed);
    if (!match) {
      throw new Error(`Malformed entry in upstream-sync-compat.sha256: ${trimmed}`);
    }
    const sha256 = match[1]!;
    const filename = match[2]!;
    if (!EXPECTED_FILENAMES.has(filename)) {
      throw new Error(`Unexpected file in upstream-sync-compat.sha256: ${filename}`);
    }
    if (seen.has(filename)) {
      throw new Error(`Duplicate entry in upstream-sync-compat.sha256: ${filename}`);
    }
    seen.add(filename);
    artifacts.push({ filename, name: toMigrationName(filename), sha256 });
  }

  if (seen.size !== EXPECTED_FILENAMES.size) {
    throw new Error(
      `upstream-sync-compat.sha256 has ${seen.size} entries; expected ${EXPECTED_FILENAMES.size}.`,
    );
  }

  if (manifestPath === MANIFEST_PATH) cachedManifest = artifacts;
  return artifacts;
}

/**
 * Verifies that `SYNC_WINDOW_PREDECESSOR` and all 41 pinned divergent migration
 * files exist in `migrationsDir` with exact matching SHA-256 digests.
 */
export function verifyUpstreamSyncCompatArtifacts(migrationsDir: string): void {
  const predPath = join(migrationsDir, `${SYNC_WINDOW_PREDECESSOR}.sql`);
  if (!existsSync(predPath)) {
    throw new Error(
      `Upstream-sync compatibility guard missing predecessor migration ${SYNC_WINDOW_PREDECESSOR}.sql.`,
    );
  }
  for (const artifact of loadUpstreamSyncCompatChecksums()) {
    verifyMigrationChecksum(migrationsDir, artifact);
  }
}

/**
 * Returns the subset of pinned filenames whose on-disk SHA-256 in
 * `migrationsDir` matches `upstream-sync-compat.sha256` exactly. Any modified
 * or missing file is omitted (fail closed).
 */
export function verifiedUpstreamSyncMigrationFiles(migrationsDir: string): Set<string> {
  const verified = new Set<string>();
  for (const artifact of loadUpstreamSyncCompatChecksums()) {
    const fullPath = join(migrationsDir, artifact.filename);
    if (!existsSync(fullPath)) continue;
    if (sha256Hex(readFileSync(fullPath)) === artifact.sha256) {
      verified.add(artifact.filename);
    }
  }
  return verified;
}

export type UpstreamSyncCompatPlan =
  | { kind: 'noop' }
  | {
      kind: 'upgrade';
      source: 'custom-dev' | 'upstream-dev';
      pendingToApply: string[];
      windowOrder: string[];
      predecessorName: string;
    }
  | {
      kind: 'unsupported';
      reason: string;
    };

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isExactPrefix(candidate: readonly string[], full: readonly string[]): boolean {
  if (candidate.length > full.length) return false;
  for (let i = 0; i < candidate.length; i += 1) {
    if (candidate[i] !== full[i]) return false;
  }
  return true;
}

/**
 * Pure, fail-closed planner for the 2026-12-16 custom/upstream merge window.
 *
 * `rows` must be in ledger run order (`ORDER BY run_on, id`).
 * `fileNames` must be in node-pg-migrate run order.
 */
export function planUpstreamSyncCompat(
  rows: readonly MigrationLedgerRow[],
  fileNames: readonly string[],
): UpstreamSyncCompatPlan {
  if (rows.length === 0) return { kind: 'noop' };

  const names = rows.map((row) => row.name);
  if (new Set(names).size !== names.length) {
    return { kind: 'unsupported', reason: 'Migration ledger contains duplicate migration names.' };
  }

  // Already a valid canonical prefix (fresh DB, partial fresh run, or already converged).
  if (isExactPrefix(names, fileNames)) {
    return { kind: 'noop' };
  }

  const predIdx = fileNames.indexOf(SYNC_WINDOW_PREDECESSOR);
  const windowStart = fileNames.indexOf(CUSTOM_SYNC_MIGRATION_NAMES[0]!);
  const windowEnd = fileNames.indexOf(
    CUSTOM_SYNC_MIGRATION_NAMES[CUSTOM_SYNC_MIGRATION_NAMES.length - 1]!,
  );
  if (predIdx === -1 || windowStart !== predIdx + 1 || windowEnd <= windowStart) {
    return {
      kind: 'unsupported',
      reason: 'Migrations directory does not contain the exact 2026-12-16 sync window.',
    };
  }

  const windowFiles = fileNames.slice(windowStart, windowEnd + 1);
  const windowSet = new Set(windowFiles);
  for (const name of [...CUSTOM_SYNC_MIGRATION_NAMES, ...UPSTREAM_SYNC_MIGRATION_NAMES]) {
    if (!windowSet.has(name)) {
      return {
        kind: 'unsupported',
        reason: `Expected sync migration ${name} is missing from the migrations window.`,
      };
    }
  }

  // Strict common prefix check before the sync window (entries 0 .. windowStart - 1).
  const checkLen = Math.min(names.length, windowStart);
  for (let i = 0; i < checkLen; i += 1) {
    if (names[i] !== fileNames[i]) {
      return {
        kind: 'unsupported',
        reason: `Migration ledger has order drift before the 2026-12-16 sync window at index ${i} (expected ${fileNames[i]}, found ${names[i]}).`,
      };
    }
  }
  if (names.length < windowStart) {
    return {
      kind: 'unsupported',
      reason: `Migration ledger stopped before ${SYNC_WINDOW_PREDECESSOR} with unexpected order.`,
    };
  }

  // Every row after the predecessor MUST belong to the exact divergence window.
  // Any unknown migration or already-applied post-window migration fails closed.
  const tailNames = names.slice(windowStart);
  for (const name of tailNames) {
    if (!windowSet.has(name)) {
      return {
        kind: 'unsupported',
        reason: `Migration ledger contains unexpected migration ${name} after ${SYNC_WINDOW_PREDECESSOR}.`,
      };
    }
  }

  const customSet = new Set(CUSTOM_SYNC_MIGRATION_NAMES);
  const upstreamSet = new Set(UPSTREAM_SYNC_MIGRATION_NAMES);
  const customBranchWindow = windowFiles.filter((name) => !upstreamSet.has(name));
  const upstreamBranchWindow = windowFiles.filter((name) => !customSet.has(name));

  // Case 1: Full custom old DB (or exact retry in progress after applying k upstream migrations).
  if (
    tailNames.length >= customBranchWindow.length &&
    arraysEqual(tailNames.slice(0, customBranchWindow.length), customBranchWindow)
  ) {
    const extra = tailNames.slice(customBranchWindow.length);
    if (isExactPrefix(extra, UPSTREAM_SYNC_MIGRATION_NAMES)) {
      return {
        kind: 'upgrade',
        source: 'custom-dev',
        pendingToApply: UPSTREAM_SYNC_MIGRATION_NAMES.slice(extra.length),
        windowOrder: windowFiles,
        predecessorName: SYNC_WINDOW_PREDECESSOR,
      };
    }
  }

  // Case 2: Full upstream old DB (or exact retry in progress after applying k custom migrations).
  if (
    tailNames.length >= upstreamBranchWindow.length &&
    arraysEqual(tailNames.slice(0, upstreamBranchWindow.length), upstreamBranchWindow)
  ) {
    const extra = tailNames.slice(upstreamBranchWindow.length);
    if (isExactPrefix(extra, CUSTOM_SYNC_MIGRATION_NAMES)) {
      return {
        kind: 'upgrade',
        source: 'upstream-dev',
        pendingToApply: CUSTOM_SYNC_MIGRATION_NAMES.slice(extra.length),
        windowOrder: windowFiles,
        predecessorName: SYNC_WINDOW_PREDECESSOR,
      };
    }
  }

  return {
    kind: 'unsupported',
    reason:
      'Migration ledger after sync predecessor does not match a clean custom-dev or upstream-dev history (fail closed).',
  };
}

export interface UpstreamSyncLedgerTx {
  readRows: () => Promise<MigrationLedgerRow[]>;
  reorderAfter: (names: readonly string[], afterName: string) => Promise<number>;
}

export interface UpstreamSyncLedgerAdapter {
  readRows: () => Promise<MigrationLedgerRow[]>;
  applyMigration: (name: string) => Promise<void>;
  withLock: <T>(fn: (tx: UpstreamSyncLedgerTx) => Promise<T>) => Promise<T>;
}

export type UpstreamSyncCompatResult =
  | { status: 'noop'; applied: []; reordered: false }
  | { status: 'unsupported'; reason: string; applied: []; reordered: false }
  | {
      status: 'upgraded';
      source: 'custom-dev' | 'upstream-dev';
      applied: string[];
      reordered: boolean;
    };

/**
 * Pure-adapter executor used by both production (`reconcileUpstreamSyncCompat`)
 * and isolated in-memory unit tests.
 */
export async function reconcileUpstreamSyncCompatWithAdapter(options: {
  migrationsDir: string;
  fileNames: readonly string[];
  adapter: UpstreamSyncLedgerAdapter;
}): Promise<UpstreamSyncCompatResult> {
  const initialRows = await options.adapter.readRows();
  const initialPlan = planUpstreamSyncCompat(initialRows, options.fileNames);
  if (initialPlan.kind === 'noop') {
    return { status: 'noop', applied: [], reordered: false };
  }
  if (initialPlan.kind === 'unsupported') {
    return { status: 'unsupported', reason: initialPlan.reason, applied: [], reordered: false };
  }

  // Verify every pinned migration's SHA-256 BEFORE executing any SQL or ledger write.
  verifyUpstreamSyncCompatArtifacts(options.migrationsDir);

  const applied: string[] = [];
  for (const name of initialPlan.pendingToApply) {
    await options.adapter.applyMigration(name);
    applied.push(name);
  }

  const reordered = await options.adapter.withLock(async (tx) => {
    const lockedRows = await tx.readRows();
    const lockedPlan = planUpstreamSyncCompat(lockedRows, options.fileNames);
    if (lockedPlan.kind === 'noop') return false;
    if (lockedPlan.kind !== 'upgrade' || lockedPlan.pendingToApply.length !== 0) {
      const detail =
        lockedPlan.kind === 'unsupported'
          ? lockedPlan.reason
          : `${lockedPlan.pendingToApply.length} migration(s) still missing`;
      throw new Error(
        `Upstream-sync compatibility upgrade failed closed before ledger reorder: unexpected ledger state (${detail}).`,
      );
    }

    const updated = await tx.reorderAfter(lockedPlan.windowOrder, lockedPlan.predecessorName);
    if (updated !== lockedPlan.windowOrder.length) {
      throw new Error(
        `Upstream-sync compatibility reorder updated ${updated}/${lockedPlan.windowOrder.length} ledger rows (fail closed).`,
      );
    }
    return true;
  });

  return {
    status: 'upgraded',
    source: initialPlan.source,
    applied,
    reordered,
  };
}

async function readLedgerRows(client: pg.Client): Promise<MigrationLedgerRow[]> {
  if (!(await ledgerExists(client))) return [];
  const result = await client.query<{ name: string; run_on: Date }>(
    `select name, run_on
       from ${LEDGER_TABLE}
      order by run_on, id`,
  );
  return result.rows.map((row) => ({ name: row.name, runOn: row.run_on }));
}

export async function reconcileUpstreamSyncCompat(options: {
  databaseUrl: string;
  migrationsDir: string;
  fileNames: readonly string[];
  applyMigration: (name: string) => Promise<void>;
}): Promise<UpstreamSyncCompatResult> {
  const adapter: UpstreamSyncLedgerAdapter = {
    readRows: () => withClient(options.databaseUrl, readLedgerRows),
    applyMigration: options.applyMigration,
    withLock: (fn) =>
      withLedgerLock(options.databaseUrl, false as never, async (client) =>
        fn({
          readRows: () => readLedgerRows(client),
          reorderAfter: async (names, afterName) =>
            (await reorderMigrationsAfter(client, names, afterName)) ?? 0,
        }),
      ),
  };

  return reconcileUpstreamSyncCompatWithAdapter({
    migrationsDir: options.migrationsDir,
    fileNames: options.fileNames,
    adapter,
  });
}
