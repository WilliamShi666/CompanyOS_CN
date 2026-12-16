import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { join } from 'node:path';
import pg from 'pg';
import {
  type MigrationLedgerRow,
  migrationLedgerRepairConnectorName,
  planLateAppliedMigrationOrderRepair,
} from './migration-ledger-repair';
import { migrationNamesInRunOrder, planMigrationStatus } from './migration-status';
import {
  CUSTOM_SYNC_MIGRATION_NAMES,
  UPSTREAM_SYNC_MIGRATION_NAMES,
} from './upstream-sync-ledger-compat';
import {
  isAffectedUpstreamSyncFork,
  planUpstreamSyncPreflight,
} from './upstream-sync-preflight';

const MIGRATIONS_DIR = join(import.meta.dir, '..', 'migrations');
const ALL_FILE_NAMES = migrationNamesInRunOrder(MIGRATIONS_DIR);
const CUSTOM_SET = new Set<string>(CUSTOM_SYNC_MIGRATION_NAMES);
const UPSTREAM_SET = new Set<string>(UPSTREAM_SYNC_MIGRATION_NAMES);

const CUSTOM_OLD_DB_NAMES = ALL_FILE_NAMES.filter((name) => !UPSTREAM_SET.has(name));
const UPSTREAM_OLD_DB_NAMES = ALL_FILE_NAMES.filter((name) => !CUSTOM_SET.has(name));

const MISSING_DECOUPLE_NAME = '20261210091853000_decouple_gitops_merge_implies';
const CN_E2B_PAIR = [
  '20261206061242676_add_cn_e2b_sandbox_provider',
  '20261206073040577_add_object_drive_storage',
] as const;
const CN_E2B_DISPLACED_PREDECESSOR =
  '20261205164720003_session_browser_open_run_unique.concurrent';
const HUMANOID_BLOCK = [
  '20261127200620822_humanoid_workspace_twin_fks',
  '20261127202007067_humanoid_tables_drop',
  '20261128075011767_artifact_kind',
  '20261128075023177_validate_artifact_kind',
  '20261128110345554_session_group_instructions',
  '20261128110345600_validate_session_group_instructions',
  '20261128121116099_session_group_memory_auto_update',
  '20261128124324164_session_group_memory_update_lease',
  '20261128140000000_session_list_permission',
  '20261129135620829_session_message_reactions',
  '20261130162831188_session_message_reactions_workspace_twin_fk',
] as const;
const HARNESS_ANCHOR = '20261201000100000_project_sessions_harness';
const CN_E2B_ANCHOR = '20261206182940484_sandbox_provider_default_platinum';

const BASE_MS = Date.parse('2026-12-01T00:00:00.000Z');

function toRows(names: readonly string[]): MigrationLedgerRow[] {
  return names.map((name, idx) => ({
    name,
    runOn: new Date(BASE_MS + idx * 1_000),
  }));
}

/**
 * Moves the 2-row `LATE_APPLIED_CN_E2B_PROVIDER` block immediately before
 * `CN_E2B_DISPLACED_PREDECESSOR` so `planLateAppliedMigrationOrderRepair`
 * triggers a 2-row `run_on` update.
 */
function displaceCnE2bPair(names: readonly string[]): string[] {
  const withoutPair = names.filter((n) => !CN_E2B_PAIR.includes(n as (typeof CN_E2B_PAIR)[number]));
  const predIdx = withoutPair.indexOf(CN_E2B_DISPLACED_PREDECESSOR);
  if (predIdx === -1) throw new Error('missing CN_E2B_DISPLACED_PREDECESSOR');
  const out = [...withoutPair];
  out.splice(predIdx, 0, ...CN_E2B_PAIR);
  return out;
}

/**
 * Moves the 11-row `LATE_APPLIED_HUMANOID_PERIOD` block immediately after the
 * 7-row harness block (`20261201000100000..20261201000700000`).
 */
function displaceHumanoidBlock(names: readonly string[]): string[] {
  const humanoidSet = new Set<string>(HUMANOID_BLOCK);
  const withoutHumanoid = names.filter((n) => !humanoidSet.has(n));
  const harnessIdx = withoutHumanoid.indexOf(HARNESS_ANCHOR);
  if (harnessIdx === -1) throw new Error('missing HARNESS_ANCHOR');
  const out = [...withoutHumanoid];
  out.splice(harnessIdx + 7, 0, ...HUMANOID_BLOCK);
  return out;
}

/**
 * Builds a synthetic 762-row divergent ledger reproducing the historical offset:
 *  - starts from the clean ordered 763-migration custom baseline
 *  - swaps zero-based slices `[671:681]` and `[681:692]` (first mismatch at index 671)
 *  - moves `add_cn_e2b_sandbox_provider` and `add_object_drive_storage` to indices 699 and 700
 *  - omits `20261210091853000_decouple_gitops_merge_implies` (= 762 rows)
 *  - 0 upstream-only migrations applied
 */
function buildHistoricalOffsetDivergent762Rows(): MigrationLedgerRow[] {
  expect(CUSTOM_OLD_DB_NAMES).toHaveLength(763);
  expect(CUSTOM_OLD_DB_NAMES[671]).toBe('20261123215124149_artifact_folders');
  expect(CUSTOM_OLD_DB_NAMES[680]).toBe('20261127134523104_humanoid_identity_and_events');
  expect(CUSTOM_OLD_DB_NAMES.slice(681, 692)).toEqual([...HUMANOID_BLOCK]);

  const cnPairSet = new Set<string>(CN_E2B_PAIR);
  const names = [
    ...CUSTOM_OLD_DB_NAMES.slice(0, 671),
    ...CUSTOM_OLD_DB_NAMES.slice(681, 692),
    ...CUSTOM_OLD_DB_NAMES.slice(671, 681),
    ...CUSTOM_OLD_DB_NAMES.slice(692),
  ].filter((name) => !cnPairSet.has(name) && name !== MISSING_DECOUPLE_NAME);

  names.splice(699, 0, ...CN_E2B_PAIR);

  expect(names).toHaveLength(762);
  expect(names[671]).toBe(HUMANOID_BLOCK[0]);
  expect(names[699]).toBe(CN_E2B_PAIR[0]);
  expect(names[700]).toBe(CN_E2B_PAIR[1]);
  expect(names.includes(MISSING_DECOUPLE_NAME)).toBe(false);
  expect(names.findIndex((name, idx) => name !== ALL_FILE_NAMES[idx])).toBe(671);
  return toRows(names);
}

describe('planUpstreamSyncPreflight — pure preflight guard', () => {
  test('rejects synthetic 762-row historical-offset divergent ledger (index 671 mismatch + missing decouple + displaced cn_e2b pair) and strict status rejects it too', () => {
    const rows = buildHistoricalOffsetDivergent762Rows();
    // Confirm legacy order repair WOULD have mutated those exact two rows if not guarded.
    const legacyOrderPlan = planLateAppliedMigrationOrderRepair(rows);
    expect(legacyOrderPlan?.reorders).toHaveLength(1);
    expect(legacyOrderPlan?.reorders[0]?.migrationNames).toEqual([...CN_E2B_PAIR]);

    expect(isAffectedUpstreamSyncFork(rows)).toBe(true);
    const decision = planUpstreamSyncPreflight(rows, ALL_FILE_NAMES);
    expect(decision.kind).toBe('reject');
    if (decision.kind === 'reject') {
      expect(decision.reason).toContain('at index 671');
      expect(decision.reason).toContain('20261123215124149_artifact_folders');
      expect(decision.reason).toContain(HUMANOID_BLOCK[0]);
    }

    expect(() =>
      planMigrationStatus(
        ALL_FILE_NAMES,
        rows.map((r) => r.name),
        { checkOrder: true },
      ),
    ).toThrow(/Not run migration .* is preceding already run migration/);
  });

  test('rejects other unsupported affected sync forks (missing decouple only, drifted custom/upstream, broken retry, unknown post-window, duplicates)', () => {
    // Missing decouple_gitops_merge_implies without entry 672 drift
    const missingDecouple = toRows(
      CUSTOM_OLD_DB_NAMES.filter((name) => name !== MISSING_DECOUPLE_NAME),
    );
    expect(planUpstreamSyncPreflight(missingDecouple, ALL_FILE_NAMES).kind).toBe('reject');

    // 763-row custom DB with entry 672 drift + displaced cn_e2b pair
    const driftedCustom = displaceCnE2bPair(CUSTOM_OLD_DB_NAMES);
    [driftedCustom[672], driftedCustom[673]] = [driftedCustom[673]!, driftedCustom[672]!];
    expect(planUpstreamSyncPreflight(toRows(driftedCustom), ALL_FILE_NAMES).kind).toBe('reject');

    // 782-row upstream DB with entry 672 drift
    const driftedUpstream = [...UPSTREAM_OLD_DB_NAMES];
    [driftedUpstream[672], driftedUpstream[673]] = [driftedUpstream[673]!, driftedUpstream[672]!];
    expect(planUpstreamSyncPreflight(toRows(driftedUpstream), ALL_FILE_NAMES).kind).toBe('reject');

    // 781-row upstream DB missing one upstream migration
    const missingUpstream = UPSTREAM_OLD_DB_NAMES.filter(
      (name) => name !== UPSTREAM_SYNC_MIGRATION_NAMES[5],
    );
    expect(planUpstreamSyncPreflight(toRows(missingUpstream), ALL_FILE_NAMES).kind).toBe('reject');

    // Out-of-order upstream migration appended to custom DB (not a valid retry)
    expect(
      planUpstreamSyncPreflight(
        toRows([...CUSTOM_OLD_DB_NAMES, UPSTREAM_SYNC_MIGRATION_NAMES[1]!]),
        ALL_FILE_NAMES,
      ).kind,
    ).toBe('reject');

    // Custom DB with extra unknown post-window migration
    expect(
      planUpstreamSyncPreflight(
        toRows([...CUSTOM_OLD_DB_NAMES, '20261216000000000_unknown_local_migration']),
        ALL_FILE_NAMES,
      ).kind,
    ).toBe('reject');

    // Duplicate row on affected fork
    expect(
      planUpstreamSyncPreflight(
        toRows([...CUSTOM_OLD_DB_NAMES, CUSTOM_OLD_DB_NAMES[0]!]),
        ALL_FILE_NAMES,
      ).kind,
    ).toBe('reject');
  });

  test('allows fresh, canonical, clean custom-dev, clean upstream-dev, and known mid-upgrade retries', () => {
    expect(planUpstreamSyncPreflight([], ALL_FILE_NAMES)).toEqual({ kind: 'allow' });
    expect(planUpstreamSyncPreflight(toRows(ALL_FILE_NAMES.slice(0, 500)), ALL_FILE_NAMES)).toEqual({
      kind: 'allow',
    });
    expect(planUpstreamSyncPreflight(toRows(ALL_FILE_NAMES.slice(0, 755)), ALL_FILE_NAMES)).toEqual({
      kind: 'allow',
    });
    expect(planUpstreamSyncPreflight(toRows(ALL_FILE_NAMES), ALL_FILE_NAMES)).toEqual({
      kind: 'allow',
    });

    const withFuture = [...ALL_FILE_NAMES, '20261216120000000_future_feature'];
    expect(planUpstreamSyncPreflight(toRows(ALL_FILE_NAMES), withFuture)).toEqual({
      kind: 'allow',
    });

    // Clean custom-dev and upstream-dev
    expect(planUpstreamSyncPreflight(toRows(CUSTOM_OLD_DB_NAMES), ALL_FILE_NAMES)).toEqual({
      kind: 'allow',
    });
    expect(planUpstreamSyncPreflight(toRows(UPSTREAM_OLD_DB_NAMES), ALL_FILE_NAMES)).toEqual({
      kind: 'allow',
    });

    // Known mid-upgrade retries (mid-apply and post-apply pre-reorder)
    expect(
      planUpstreamSyncPreflight(
        toRows([...CUSTOM_OLD_DB_NAMES, ...UPSTREAM_SYNC_MIGRATION_NAMES.slice(0, 5)]),
        ALL_FILE_NAMES,
      ),
    ).toEqual({ kind: 'allow' });
    expect(
      planUpstreamSyncPreflight(
        toRows([...CUSTOM_OLD_DB_NAMES, ...UPSTREAM_SYNC_MIGRATION_NAMES]),
        ALL_FILE_NAMES,
      ),
    ).toEqual({ kind: 'allow' });
    expect(
      planUpstreamSyncPreflight(
        toRows([...UPSTREAM_OLD_DB_NAMES, ...CUSTOM_SYNC_MIGRATION_NAMES.slice(0, 4)]),
        ALL_FILE_NAMES,
      ),
    ).toEqual({ kind: 'allow' });
    expect(
      planUpstreamSyncPreflight(
        toRows([...UPSTREAM_OLD_DB_NAMES, ...CUSTOM_SYNC_MIGRATION_NAMES]),
        ALL_FILE_NAMES,
      ),
    ).toEqual({ kind: 'allow' });
  });

  test('preserves clean DBs needing legitimate 2026-12-08 late-applied order repairs', () => {
    // Full clean custom-dev (763 rows) with both legacy late-applied blocks still unrepaired
    const cleanSkewedCustom = displaceHumanoidBlock(displaceCnE2bPair(CUSTOM_OLD_DB_NAMES));
    expect(planUpstreamSyncPreflight(toRows(cleanSkewedCustom), ALL_FILE_NAMES)).toEqual({
      kind: 'allow',
    });

    // Pre-2026-12-08 clean DB stopping at CN_E2B_ANCHOR with both legacy late-applied blocks
    const anchorIdx = ALL_FILE_NAMES.indexOf(CN_E2B_ANCHOR);
    const cleanPreDec8 = displaceHumanoidBlock(
      displaceCnE2bPair(ALL_FILE_NAMES.slice(0, anchorIdx + 1)),
    );
    expect(planUpstreamSyncPreflight(toRows(cleanPreDec8), ALL_FILE_NAMES)).toEqual({
      kind: 'allow',
    });
  });

  test('preserves old pre-sync legitimate history-repair paths and post-sync converged worktree order', () => {
    // 1. Legacy SANDBOX_DEADLINE_RENAMES (missing connector migration)
    const connectorIdx = ALL_FILE_NAMES.indexOf(migrationLedgerRepairConnectorName);
    const legacyDeadlineRows = toRows([
      ...ALL_FILE_NAMES.slice(0, connectorIdx),
      '20260729181733802_sandbox_deadline',
      '20260729181804675_sandbox_deadline_index.concurrent',
    ]);
    expect(isAffectedUpstreamSyncFork(legacyDeadlineRows)).toBe(false);
    expect(planUpstreamSyncPreflight(legacyDeadlineRows, ALL_FILE_NAMES)).toEqual({
      kind: 'allow',
    });

    // 2. Legacy APP_ACCESS_RENAMES
    const appAccessIdx = ALL_FILE_NAMES.indexOf('20260807211250000_add_app_access_control');
    const legacyAppAccessRows = toRows([
      ...ALL_FILE_NAMES.slice(0, appAccessIdx),
      '20260807192000000_add_app_access_control',
      '20260807192000001_validate_app_access_constraints',
    ]);
    expect(isAffectedUpstreamSyncFork(legacyAppAccessRows)).toBe(false);
    expect(planUpstreamSyncPreflight(legacyAppAccessRows, ALL_FILE_NAMES)).toEqual({
      kind: 'allow',
    });

    // 3. Legacy EARLY_APPLIED_MIGRATIONS (session_list_keyset_index.concurrent)
    const earlyIdx = ALL_FILE_NAMES.indexOf('20260916150159063_session_list_keyset_index.concurrent');
    const earlyAppliedRows = toRows([
      ...ALL_FILE_NAMES.slice(0, earlyIdx - 3),
      '20260916150159063_session_list_keyset_index.concurrent',
    ]);
    expect(isAffectedUpstreamSyncFork(earlyAppliedRows)).toBe(false);
    expect(planUpstreamSyncPreflight(earlyAppliedRows, ALL_FILE_NAMES)).toEqual({
      kind: 'allow',
    });

    // 4. Pre-sync local DB missing centralized_audit_v2
    const auditIdx = ALL_FILE_NAMES.indexOf('20260807221200000_centralized_audit_v2');
    const missingAuditV2Rows = toRows(
      ALL_FILE_NAMES.slice(0, auditIdx + 5).filter(
        (name) => name !== '20260807221200000_centralized_audit_v2',
      ),
    );
    expect(isAffectedUpstreamSyncFork(missingAuditV2Rows)).toBe(false);
    expect(planUpstreamSyncPreflight(missingAuditV2Rows, ALL_FILE_NAMES)).toEqual({
      kind: 'allow',
    });

    // 5. Post-sync converged DB with out-of-order post-sync local worktree migrations
    const filesWithTwoFuture = [
      ...ALL_FILE_NAMES,
      '20261216100000000_dev_feature',
      '20261217100000000_worktree_feature',
    ];
    const worktreeConvergedRows = toRows([
      ...ALL_FILE_NAMES,
      '20261217100000000_worktree_feature',
    ]);
    expect(isAffectedUpstreamSyncFork(worktreeConvergedRows)).toBe(false);
    expect(planUpstreamSyncPreflight(worktreeConvergedRows, filesWithTwoFuture)).toEqual({
      kind: 'allow',
    });
  });
});

describe('migrate.ts entrypoint — zero writes on unsupported fork refusal', () => {
  const actual = require('node-pg-migrate') as typeof import('node-pg-migrate');
  const actualRuntimeOverrides = require('./migration-runtime-overrides') as typeof import('./migration-runtime-overrides');
  let onRunnerCall: ((opts: Record<string, unknown>) => void) | null = null;
  const runnerMock = mock(async (opts: unknown) => {
    onRunnerCall?.(opts as Record<string, unknown>);
    return [];
  });
  let stubbed = true;
  mock.module('node-pg-migrate', () => ({
    ...actual,
    runner: (...args: Parameters<typeof actual.runner>) =>
      stubbed ? runnerMock(...args) : actual.runner(...args),
  }));
  mock.module('./migration-runtime-overrides', () => ({
    ...actualRuntimeOverrides,
    materializeMigrationRuntimeDirectory: (
      ...args: Parameters<typeof actualRuntimeOverrides.materializeMigrationRuntimeDirectory>
    ) =>
      stubbed
        ? { path: args[0], appliedOverrides: [], cleanup: () => {} }
        : actualRuntimeOverrides.materializeMigrationRuntimeDirectory(...args),
  }));

  const connect = spyOn(pg.Client.prototype, 'connect').mockImplementation(async function (
    this: pg.Client,
  ) {
    return this;
  });
  const end = spyOn(pg.Client.prototype, 'end').mockImplementation(async () => {});
  const query = spyOn(pg.Client.prototype, 'query');
  let onExitCall: ((code: unknown) => void) | null = null;
  const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
    onExitCall?.(code);
  }) as never);
  const log = spyOn(console, 'log').mockImplementation(() => {});
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  const errorLog = spyOn(console, 'error').mockImplementation(() => {});

  const originalArgv = process.argv;
  const originalUrl = process.env.DATABASE_URL;

  beforeEach(() => {
    onRunnerCall = null;
    onExitCall = null;
    runnerMock.mockClear();
    exitSpy.mockClear();
    errorLog.mockClear();
    query.mockReset();
    process.env.DATABASE_URL = 'postgres://synthetic@127.0.0.1:5432/synthetic';
  });

  afterEach(() => {
    onRunnerCall = null;
    onExitCall = null;
    process.argv = originalArgv;
  });

  afterAll(() => {
    stubbed = false;
    connect.mockRestore();
    end.mockRestore();
    query.mockRestore();
    exitSpy.mockRestore();
    log.mockRestore();
    warn.mockRestore();
    errorLog.mockRestore();
    if (originalUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalUrl;
  });

  interface LedgerRecord {
    id: number;
    name: string;
    run_on: Date;
  }

  async function runMigrateCommand(
    cmd: 'up' | 'local-up',
    initialRows: readonly MigrationLedgerRow[],
    tag: string,
  ) {
    let nextId = initialRows.length + 1;
    const ledger: LedgerRecord[] = initialRows.map((r, i) => ({
      id: i + 1,
      name: r.name,
      run_on: new Date(r.runOn.getTime()),
    }));
    const sqlLog: string[] = [];
    const writeSql: string[] = [];

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    onExitCall = () => resolveDone();
    onRunnerCall = (opts) => {
      if (typeof opts.file === 'string' && !ledger.some((r) => r.name === opts.file)) {
        const lastMs = ledger.reduce((max, r) => Math.max(max, r.run_on.getTime()), BASE_MS);
        ledger.push({ id: nextId++, name: opts.file, run_on: new Date(lastMs + 1_000) });
      }
      if (opts.count === Number.POSITIVE_INFINITY) {
        resolveDone();
      }
    };

    query.mockImplementation(async (sql: unknown, params?: unknown[]) => {
      const text = String(sql).trim();
      const lower = text.toLowerCase();
      sqlLog.push(text);

      if (
        lower.startsWith('update') ||
        lower.startsWith('insert') ||
        lower.startsWith('delete') ||
        lower.startsWith('drop') ||
        lower.startsWith('create') ||
        lower.startsWith('alter') ||
        lower.startsWith('lock') ||
        lower === 'begin'
      ) {
        writeSql.push(text);
      }

      if (lower.includes("to_regclass('kortix.accounts')")) {
        return { rows: [{ exists: true, basejump: false, managed: true }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] };
      }
      if (lower.includes("to_regclass('auth.users')")) {
        return { rows: [{ ok: true }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] };
      }
      if (lower.includes('to_regclass')) {
        return { rows: [{ exists: ledger.length > 0 }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] };
      }
      if (lower.includes('count(*)')) {
        return { rows: [{ n: ledger.length, count: 0 }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] };
      }
      if (lower.startsWith('select name, run_on') && lower.includes('pgmigrations')) {
        const sorted = [...ledger]
          .sort((a, b) => a.run_on.getTime() - b.run_on.getTime() || a.id - b.id)
          .map((row) => ({ name: row.name, run_on: new Date(row.run_on.getTime()) }));
        return { rows: sorted, rowCount: sorted.length, command: 'SELECT', oid: 0, fields: [] };
      }
      if (lower.startsWith('select name from') && lower.includes('pgmigrations')) {
        const sorted = [...ledger]
          .sort((a, b) => a.run_on.getTime() - b.run_on.getTime() || a.id - b.id)
          .map((row) => ({ name: row.name }));
        return { rows: sorted, rowCount: sorted.length, command: 'SELECT', oid: 0, fields: [] };
      }
      if (lower.startsWith('update kortix_migrations.pgmigrations as target') && lower.includes('anchor.run_on')) {
        const names = (params?.[0] as string[]) ?? [];
        const afterName = String(params?.[1] ?? '');
        const anchor = ledger.find((r) => r.name === afterName);
        if (!anchor) return { rows: [], rowCount: 0, command: 'UPDATE', oid: 0, fields: [] };
        let updated = 0;
        names.forEach((name, idx) => {
          const row = ledger.find((r) => r.name === name);
          if (row) {
            row.run_on = new Date(anchor.run_on.getTime() + (idx + 1));
            updated += 1;
          }
        });
        return { rows: [], rowCount: updated, command: 'UPDATE', oid: 0, fields: [] };
      }
      if (lower.startsWith('update kortix_migrations.pgmigrations as target')) {
        const names = (params?.[0] as string[]) ?? [];
        const beforeMs = Date.parse(String(params?.[1] ?? ''));
        if (!Number.isNaN(beforeMs)) {
          names.forEach((name, idx) => {
            const row = ledger.find((r) => r.name === name);
            if (row) row.run_on = new Date(beforeMs - (names.length - idx));
          });
        }
        return { rows: [], rowCount: names.length, command: 'UPDATE', oid: 0, fields: [] };
      }
      if (lower.startsWith('update kortix_migrations.pgmigrations') && lower.includes('set name = $2')) {
        const [legacyName, currentName] = (params as [string, string]) ?? [];
        const row = ledger.find((r) => r.name === legacyName);
        if (row && !ledger.some((r) => r.name === currentName)) {
          row.name = currentName;
          return { rows: [], rowCount: 1, command: 'UPDATE', oid: 0, fields: [] };
        }
        return { rows: [], rowCount: 0, command: 'UPDATE', oid: 0, fields: [] };
      }
      if (lower.startsWith('update kortix_migrations.pgmigrations') && lower.includes('set run_on = $2')) {
        const [targetName, runOnStr] = (params as [string, string]) ?? [];
        const row = ledger.find((r) => r.name === targetName);
        if (row) {
          row.run_on = new Date(Date.parse(runOnStr) - 1);
          return { rows: [], rowCount: 1, command: 'UPDATE', oid: 0, fields: [] };
        }
        return { rows: [], rowCount: 0, command: 'UPDATE', oid: 0, fields: [] };
      }

      return { rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] };
    });

    process.argv = ['bun', 'migrate.ts', cmd];
    await import(`./migrate.ts?preflight-${tag}`);
    await done;
    await new Promise((resolve) => setTimeout(resolve, 20));

    return {
      ledger,
      sqlLog,
      writeSql,
      exitCalls: exitSpy.mock.calls.map(([code]) => code),
      errors: errorLog.mock.calls.map(([err]) => String(err)),
      runnerCalls: runnerMock.mock.calls.map(([opts]) => opts as Record<string, unknown>),
    };
  }

  test('migrate.ts up rejects synthetic 762-row historical-offset divergent ledger BEFORE any ledger write (0 run_on mutations)', async () => {
    const initial = buildHistoricalOffsetDivergent762Rows();
    const res = await runMigrateCommand('up', initial, 'historical-offset-762-up');

    expect(res.exitCalls).toEqual([1]);
    expect(res.errors.join('\n')).toContain('unsupported 2026-12-16 sync fork');
    expect(res.errors.join('\n')).toContain('at index 671');
    expect(res.writeSql).toEqual([]);
    expect(res.runnerCalls).toEqual([]);
    expect(res.ledger.map((r) => ({ name: r.name, runOn: r.run_on }))).toEqual(initial);
  });

  test('migrate.ts local-up rejects synthetic 762-row historical-offset divergent ledger BEFORE any ledger write or local repair', async () => {
    const initial = buildHistoricalOffsetDivergent762Rows();
    const res = await runMigrateCommand('local-up', initial, 'historical-offset-762-local-up');

    expect(res.exitCalls).toEqual([1]);
    expect(res.errors.join('\n')).toContain('unsupported 2026-12-16 sync fork');
    expect(res.errors.join('\n')).toContain('at index 671');
    expect(res.writeSql).toEqual([]);
    expect(res.runnerCalls).toEqual([]);
    expect(res.ledger.map((r) => ({ name: r.name, runOn: r.run_on }))).toEqual(initial);
  });

  test('migrate.ts up still runs legitimate legacy late-applied order repair on clean skewed custom-dev DB', async () => {
    const cleanSkewedCustom = toRows(displaceCnE2bPair(CUSTOM_OLD_DB_NAMES));
    const res = await runMigrateCommand('up', cleanSkewedCustom, 'clean-skewed-custom-up');

    expect(res.exitCalls).toEqual([]);
    expect(res.writeSql.some((sql) => sql.toLowerCase().startsWith('update'))).toBe(true);
    expect(res.runnerCalls.length).toBeGreaterThan(0);
    // Converged ledger matches canonical ALL_FILE_NAMES order
    const finalOrder = [...res.ledger]
      .sort((a, b) => a.run_on.getTime() - b.run_on.getTime() || a.id - b.id)
      .map((r) => r.name);
    expect(finalOrder).toEqual(ALL_FILE_NAMES);
  });

  test('migrate.ts up still runs old pre-sync legacy rename repair without interference', async () => {
    const connectorIdx = ALL_FILE_NAMES.indexOf(migrationLedgerRepairConnectorName);
    const legacyRows = toRows([
      ...ALL_FILE_NAMES.slice(0, connectorIdx),
      migrationLedgerRepairConnectorName,
      '20260729181733802_sandbox_deadline',
      '20260729181804675_sandbox_deadline_index.concurrent',
    ]);
    const res = await runMigrateCommand('up', legacyRows, 'legacy-rename-up');

    expect(res.exitCalls).toEqual([]);
    expect(res.ledger.some((r) => r.name === '20260730000452547_sandbox_deadline')).toBe(true);
    expect(res.ledger.some((r) => r.name === '20260729181733802_sandbox_deadline')).toBe(false);
    expect(res.runnerCalls.length).toBeGreaterThan(0);
  });
});
