import type pg from 'pg';
import { withClient } from '../src/with-client';
import { LEDGER_TABLE, ledgerExists } from './migration-ledger';
import {
  type MigrationLedgerRow,
  migrationLedgerRepairConnectorName,
  planLateAppliedMigrationOrderRepair,
  planMigrationLedgerRepair,
} from './migration-ledger-repair';
import {
  CUSTOM_SYNC_MIGRATION_NAMES,
  UPSTREAM_SYNC_MIGRATION_NAMES,
  planUpstreamSyncCompat,
} from './upstream-sync-ledger-compat';

const CUSTOM_SYNC_SET = new Set<string>(CUSTOM_SYNC_MIGRATION_NAMES);
const UPSTREAM_SYNC_SET = new Set<string>(UPSTREAM_SYNC_MIGRATION_NAMES);
const SANDBOX_DEADLINE_CURRENT_NAMES = new Set<string>([
  '20260730000452547_sandbox_deadline',
  '20260730000452600_sandbox_deadline_index.concurrent',
]);

export type UpstreamSyncPreflightPlan =
  | { kind: 'allow' }
  | { kind: 'reject'; reason: string };

/**
 * Identifies ledgers that have entered one side of the 2026-12-16 custom vs.
 * upstream divergence without having converged both sides yet.
 *
 * Pre-sync ledgers (0 custom-only and 0 upstream-only) and already-converged
 * ledgers (all 11 custom-only and all 30 upstream-only) return false so legacy
 * pre-sync repairs and post-sync cross-worktree local-up runs remain untouched.
 */
export function isAffectedUpstreamSyncFork(rows: readonly MigrationLedgerRow[]): boolean {
  let customCount = 0;
  let upstreamCount = 0;
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.name)) continue;
    seen.add(row.name);
    if (CUSTOM_SYNC_SET.has(row.name)) customCount += 1;
    else if (UPSTREAM_SYNC_SET.has(row.name)) upstreamCount += 1;
  }

  const hasCustom = customCount > 0;
  const hasUpstream = upstreamCount > 0;
  const missingCustom = customCount < CUSTOM_SYNC_MIGRATION_NAMES.length;
  const missingUpstream = upstreamCount < UPSTREAM_SYNC_MIGRATION_NAMES.length;
  return (hasCustom && missingUpstream) || (hasUpstream && missingCustom);
}

/**
 * Pure in-memory projection of the ledger order after `repairMigrationLedger()`
 * (renames + known late-applied block reorders), with zero database mutations.
 * Lets preflight allow clean databases whose only skew is a known historical
 * repair while rejecting unsupported forks before any repair touches `run_on`.
 */
function projectLegacyLedgerRepairs(rows: readonly MigrationLedgerRow[]): MigrationLedgerRow[] {
  const projected = rows.map((row) => ({ name: row.name, runOn: row.runOn }));
  let renamePlan: ReturnType<typeof planMigrationLedgerRepair>;
  try {
    renamePlan = planMigrationLedgerRepair(projected);
  } catch {
    return projected;
  }
  const orderPlan = planLateAppliedMigrationOrderRepair(projected);
  if (!renamePlan && !orderPlan) return projected;

  if (renamePlan) {
    const renameMap = new Map(renamePlan.renames.map((r) => [r.legacyName, r.currentName]));
    for (const row of projected) {
      const renamed = renameMap.get(row.name);
      if (renamed) row.name = renamed;
    }

    if (renamePlan.legacyRunOn) {
      const existingConnectorIdx = projected.findIndex(
        (row) => row.name === migrationLedgerRepairConnectorName,
      );
      const connectorRow: MigrationLedgerRow =
        existingConnectorIdx !== -1
          ? projected.splice(existingConnectorIdx, 1)[0]!
          : { name: migrationLedgerRepairConnectorName, runOn: renamePlan.legacyRunOn };

      const firstDeadlineIdx = projected.findIndex((row) =>
        SANDBOX_DEADLINE_CURRENT_NAMES.has(row.name),
      );
      if (firstDeadlineIdx !== -1) {
        projected.splice(firstDeadlineIdx, 0, connectorRow);
      } else {
        projected.push(connectorRow);
      }
    }
  }

  for (const reorder of orderPlan?.reorders ?? []) {
    const moveSet = new Set(reorder.migrationNames);
    const movedByName = new Map<string, MigrationLedgerRow>();
    const remaining: MigrationLedgerRow[] = [];
    for (const row of projected) {
      if (moveSet.has(row.name) && !movedByName.has(row.name)) {
        movedByName.set(row.name, row);
      } else {
        remaining.push(row);
      }
    }
    const anchorIdx = remaining.findIndex((row) => row.name === reorder.beforeName);
    if (anchorIdx === -1 || movedByName.size !== reorder.migrationNames.length) {
      continue;
    }
    const movedRows = reorder.migrationNames.map((name) => movedByName.get(name)!);
    remaining.splice(anchorIdx, 0, ...movedRows);
    projected.length = 0;
    projected.push(...remaining);
  }

  return projected;
}

/**
 * Pure preflight check run BEFORE any ledger mutation or bootstrap step on
 * upgrade commands (`up`, `local-up`, `preview-up`, `bootstrap`).
 *
 * Delegates directly to `planUpstreamSyncCompat` (no duplicate sync rules):
 *  - Fresh DBs, canonical prefixes, clean `custom-dev`, clean `upstream-dev`,
 *    and exact mid-upgrade retries are allowed immediately.
 *  - Non-affected ledgers (pre-sync DBs needing legacy rename/audit-v2/early-
 *    applied repairs, or already-converged DBs with post-sync local-up order)
 *    are allowed so existing repair and worktree paths remain intact.
 *  - Affected 2026-12-16 sync forks whose ledger STILL plans as `unsupported`
 *    even after projecting legacy repairs are rejected before any DB write.
 */
export function planUpstreamSyncPreflight(
  rows: readonly MigrationLedgerRow[],
  fileNames: readonly string[],
): UpstreamSyncPreflightPlan {
  if (rows.length === 0) return { kind: 'allow' };

  const initialPlan = planUpstreamSyncCompat(rows, fileNames);
  if (initialPlan.kind !== 'unsupported') {
    return { kind: 'allow' };
  }

  if (!isAffectedUpstreamSyncFork(rows)) {
    return { kind: 'allow' };
  }

  const projectedPlan = planUpstreamSyncCompat(projectLegacyLedgerRepairs(rows), fileNames);
  if (projectedPlan.kind !== 'unsupported') {
    return { kind: 'allow' };
  }

  return { kind: 'reject', reason: projectedPlan.reason };
}

async function readLedgerRowsReadOnly(client: pg.Client): Promise<MigrationLedgerRow[]> {
  if (!(await ledgerExists(client))) return [];
  const result = await client.query<{ name: string; run_on: Date }>(
    `select name, run_on
       from ${LEDGER_TABLE}
      order by run_on, id`,
  );
  return result.rows.map((row) => ({ name: row.name, runOn: row.run_on }));
}

export async function assertSupportedUpstreamSyncHistory(options: {
  databaseUrl: string;
  fileNames: readonly string[];
}): Promise<void> {
  const rows = await withClient(options.databaseUrl, readLedgerRowsReadOnly);
  const decision = planUpstreamSyncPreflight(rows, options.fileNames);
  if (decision.kind === 'reject') {
    throw new Error(
      `Refusing migration upgrade on unsupported 2026-12-16 sync fork before any ledger writes: ${decision.reason}`,
    );
  }
}
