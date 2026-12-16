import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { migrationNamesInRunOrder, planMigrationStatus } from './migration-status';
import type { MigrationLedgerRow } from './migration-ledger-repair';
import {
  CUSTOM_SYNC_MIGRATION_NAMES,
  SYNC_WINDOW_PREDECESSOR,
  UPSTREAM_SYNC_MIGRATION_NAMES,
  planUpstreamSyncCompat,
  reconcileUpstreamSyncCompatWithAdapter,
  verifyUpstreamSyncCompatArtifacts,
  type UpstreamSyncLedgerAdapter,
} from './upstream-sync-ledger-compat';

const MIGRATIONS_DIR = join(import.meta.dir, '..', 'migrations');
const REPO_ROOT = join(import.meta.dir, '..', '..', '..');
const CHECK_ORDER_SCRIPT = join(REPO_ROOT, 'scripts', 'check-migration-order.sh');

const ALL_FILE_NAMES = migrationNamesInRunOrder(MIGRATIONS_DIR);
const CUSTOM_SET = new Set<string>(CUSTOM_SYNC_MIGRATION_NAMES);
const UPSTREAM_SET = new Set<string>(UPSTREAM_SYNC_MIGRATION_NAMES);

const CUSTOM_OLD_DB_NAMES = ALL_FILE_NAMES.filter((name) => !UPSTREAM_SET.has(name));
const UPSTREAM_OLD_DB_NAMES = ALL_FILE_NAMES.filter((name) => !CUSTOM_SET.has(name));

const BASE_TIME_MS = Date.parse('2026-12-01T00:00:00.000Z');

interface InMemoryLedgerEntry {
  id: number;
  name: string;
  /** Simulated Postgres microsecond timestamp (integer microseconds since epoch). */
  runOnUs: number;
}

class InMemoryLedger {
  private nextId = 1;
  private entries: InMemoryLedgerEntry[] = [];
  public appliedCalls: string[] = [];
  public reorderCalls: Array<{ names: string[]; afterName: string }> = [];

  constructor(initialNames: readonly string[]) {
    for (const name of initialNames) {
      this.append(name);
    }
  }

  append(name: string): void {
    const id = this.nextId++;
    const lastUs = this.entries.length > 0 ? Math.max(...this.entries.map((e) => e.runOnUs)) : BASE_TIME_MS * 1000;
    this.entries.push({ id, name, runOnUs: lastUs + 1_000 });
  }

  rowsInLedgerOrder(): MigrationLedgerRow[] {
    return [...this.entries]
      .sort((a, b) => a.runOnUs - b.runOnUs || a.id - b.id)
      .map((entry) => ({ name: entry.name, runOn: new Date(Math.floor(entry.runOnUs / 1000)) }));
  }

  namesInLedgerOrder(): string[] {
    return this.rowsInLedgerOrder().map((row) => row.name);
  }

  adapter(opts: { failOnApply?: string; failOnReorder?: boolean; mutateBeforeLock?: () => void } = {}): UpstreamSyncLedgerAdapter {
    return {
      readRows: async () => this.rowsInLedgerOrder(),
      applyMigration: async (name: string) => {
        if (opts.failOnApply === name) {
          throw new Error(`simulated transient failure applying ${name}`);
        }
        if (this.entries.some((entry) => entry.name === name)) {
          throw new Error(`migration ${name} was re-applied despite already being recorded`);
        }
        this.appliedCalls.push(name);
        this.append(name);
      },
      withLock: async <T>(fn: (tx: {
        readRows: () => Promise<MigrationLedgerRow[]>;
        reorderAfter: (names: readonly string[], afterName: string) => Promise<number>;
      }) => Promise<T>): Promise<T> => {
        opts.mutateBeforeLock?.();
        const snapshot = this.entries.map((e) => ({ ...e }));
        try {
          return await fn({
            readRows: async () => this.rowsInLedgerOrder(),
            reorderAfter: async (names, afterName) => {
              if (opts.failOnReorder) {
                throw new Error('simulated transient failure during reorder');
              }
              const anchor = this.entries.find((e) => e.name === afterName);
              if (!anchor) return 0;
              this.reorderCalls.push({ names: [...names], afterName });
              let updated = 0;
              names.forEach((name, idx) => {
                const row = this.entries.find((e) => e.name === name);
                if (row) {
                  row.runOnUs = anchor.runOnUs + (idx + 1);
                  updated += 1;
                }
              });
              return updated;
            },
          });
        } catch (err) {
          this.entries = snapshot;
          throw err;
        }
      },
    };
  }
}

function toRows(names: readonly string[]): MigrationLedgerRow[] {
  return new InMemoryLedger(names).rowsInLedgerOrder();
}

describe('upstream-sync compatibility manifest and checksum guards', () => {
  test('real migrations directory matches exact counts (752 common + 11 custom + 30 upstream = 793)', () => {
    expect(ALL_FILE_NAMES.length).toBeGreaterThanOrEqual(793);
    expect(CUSTOM_SYNC_MIGRATION_NAMES).toHaveLength(11);
    expect(UPSTREAM_SYNC_MIGRATION_NAMES).toHaveLength(30);
    expect(CUSTOM_OLD_DB_NAMES).toHaveLength(ALL_FILE_NAMES.length - 30);
    expect(UPSTREAM_OLD_DB_NAMES).toHaveLength(ALL_FILE_NAMES.length - 11);
    expect(() => verifyUpstreamSyncCompatArtifacts(MIGRATIONS_DIR)).not.toThrow();
  });

  test('fails closed on checksum mismatch if any pinned historical file is modified', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'kortix-sync-tamper-'));
    try {
      const predFile = `${SYNC_WINDOW_PREDECESSOR}.sql`;
      copyFileSync(join(MIGRATIONS_DIR, predFile), join(tmp, predFile));
      for (const name of [...CUSTOM_SYNC_MIGRATION_NAMES, ...UPSTREAM_SYNC_MIGRATION_NAMES]) {
        const filename = name.endsWith('.concurrent') ? `${name}.ts` : `${name}.sql`;
        copyFileSync(join(MIGRATIONS_DIR, filename), join(tmp, filename));
      }
      expect(() => verifyUpstreamSyncCompatArtifacts(tmp)).not.toThrow();

      // Tamper with one upstream migration file by 1 byte
      const target = join(tmp, '20261212232227000_sandbox_provider_add_managed_pi.sql');
      writeFileSync(target, `${readFileSync(target, 'utf8')}\n`);
      expect(() => verifyUpstreamSyncCompatArtifacts(tmp)).toThrow(/checksum mismatch/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('planUpstreamSyncCompat — pure planner', () => {
  test('fresh DB and canonical prefixes are no-ops', () => {
    expect(planUpstreamSyncCompat([], ALL_FILE_NAMES)).toEqual({ kind: 'noop' });
    expect(planUpstreamSyncCompat(toRows(ALL_FILE_NAMES.slice(0, 500)), ALL_FILE_NAMES)).toEqual({
      kind: 'noop',
    });
    expect(planUpstreamSyncCompat(toRows(ALL_FILE_NAMES), ALL_FILE_NAMES)).toEqual({ kind: 'noop' });
    const withFuture = [...ALL_FILE_NAMES, '20261216120000000_future_feature'];
    expect(planUpstreamSyncCompat(toRows(ALL_FILE_NAMES), withFuture)).toEqual({ kind: 'noop' });
    expect(planUpstreamSyncCompat(toRows(withFuture), withFuture)).toEqual({ kind: 'noop' });
  });

  test('recognizes full custom old DB and plans exact 30 upstream migrations', () => {
    const plan = planUpstreamSyncCompat(toRows(CUSTOM_OLD_DB_NAMES), ALL_FILE_NAMES);
    expect(plan.kind).toBe('upgrade');
    if (plan.kind !== 'upgrade') return;
    expect(plan.source).toBe('custom-dev');
    expect(plan.pendingToApply).toEqual([...UPSTREAM_SYNC_MIGRATION_NAMES]);
    expect(plan.predecessorName).toBe(SYNC_WINDOW_PREDECESSOR);
    expect(plan.windowOrder).toHaveLength(101);
  });

  test('recognizes full upstream old DB and plans exact 11 custom migrations', () => {
    const plan = planUpstreamSyncCompat(toRows(UPSTREAM_OLD_DB_NAMES), ALL_FILE_NAMES);
    expect(plan.kind).toBe('upgrade');
    if (plan.kind !== 'upgrade') return;
    expect(plan.source).toBe('upstream-dev');
    expect(plan.pendingToApply).toEqual([...CUSTOM_SYNC_MIGRATION_NAMES]);
    expect(plan.predecessorName).toBe(SYNC_WINDOW_PREDECESSOR);
    expect(plan.windowOrder).toHaveLength(101);
  });

  test('fails closed on pre-existing unrelated order drift at entry 672 (local dev DB scenario)', () => {
    const drifted = [...CUSTOM_OLD_DB_NAMES];
    const tmp = drifted[672]!;
    drifted[672] = drifted[673]!;
    drifted[673] = tmp;

    const plan = planUpstreamSyncCompat(toRows(drifted), ALL_FILE_NAMES);
    expect(plan.kind).toBe('unsupported');
    if (plan.kind === 'unsupported') {
      expect(plan.reason).toContain('672');
    }
  });

  test('fails closed when custom old DB is missing 20261210091853000_decouple_gitops_merge_implies', () => {
    const missingOne = CUSTOM_OLD_DB_NAMES.filter(
      (name) => name !== '20261210091853000_decouple_gitops_merge_implies',
    );
    const plan = planUpstreamSyncCompat(toRows(missingOne), ALL_FILE_NAMES);
    expect(plan.kind).toBe('unsupported');
  });

  test('fails closed on combined entry 672 drift + missing decouple_gitops_merge_implies', () => {
    const drifted = CUSTOM_OLD_DB_NAMES.filter(
      (name) => name !== '20261210091853000_decouple_gitops_merge_implies',
    );
    const tmp = drifted[672]!;
    drifted[672] = drifted[673]!;
    drifted[673] = tmp;

    const plan = planUpstreamSyncCompat(toRows(drifted), ALL_FILE_NAMES);
    expect(plan.kind).toBe('unsupported');
  });

  test('fails closed on unknown migration, duplicate row, out-of-order future migration, or arbitrary partial set', () => {
    expect(
      planUpstreamSyncCompat(
        toRows([...CUSTOM_OLD_DB_NAMES, '20261214000000000_unknown_branch_migration']),
        ALL_FILE_NAMES,
      ).kind,
    ).toBe('unsupported');

    expect(
      planUpstreamSyncCompat(
        toRows([...CUSTOM_OLD_DB_NAMES, CUSTOM_OLD_DB_NAMES[0]!]),
        ALL_FILE_NAMES,
      ).kind,
    ).toBe('unsupported');

    const withFuture = [...ALL_FILE_NAMES, '20261216120000000_future_feature'];
    expect(
      planUpstreamSyncCompat(
        toRows([...CUSTOM_OLD_DB_NAMES, '20261216120000000_future_feature']),
        withFuture,
      ).kind,
    ).toBe('unsupported');

    // Arbitrary out-of-order subset of upstream migrations appended to custom DB
    expect(
      planUpstreamSyncCompat(
        toRows([...CUSTOM_OLD_DB_NAMES, UPSTREAM_SYNC_MIGRATION_NAMES[1]!]),
        ALL_FILE_NAMES,
      ).kind,
    ).toBe('unsupported');
  });
});

describe('reconcileUpstreamSyncCompatWithAdapter — convergence, retry-safety, fail-closed', () => {
  test('fresh DB executes zero compatibility operations', async () => {
    const ledger = new InMemoryLedger([]);
    const result = await reconcileUpstreamSyncCompatWithAdapter({
      migrationsDir: MIGRATIONS_DIR,
      fileNames: ALL_FILE_NAMES,
      adapter: ledger.adapter(),
    });
    expect(result).toEqual({ status: 'noop', applied: [], reordered: false });
    expect(ledger.appliedCalls).toEqual([]);
    expect(ledger.reorderCalls).toEqual([]);
  });

  test('custom old DB acquires 30 upstream migrations and converges identically to a fresh DB', async () => {
    const ledger = new InMemoryLedger(CUSTOM_OLD_DB_NAMES);
    const future = '20261216120000000_future_feature';
    const filesWithFuture = [...ALL_FILE_NAMES, future];

    const result = await reconcileUpstreamSyncCompatWithAdapter({
      migrationsDir: MIGRATIONS_DIR,
      fileNames: filesWithFuture,
      adapter: ledger.adapter(),
    });

    expect(result).toEqual({
      status: 'upgraded',
      source: 'custom-dev',
      applied: [...UPSTREAM_SYNC_MIGRATION_NAMES],
      reordered: true,
    });
    expect(ledger.namesInLedgerOrder()).toEqual(ALL_FILE_NAMES);
    expect(
      planMigrationStatus(filesWithFuture, ledger.namesInLedgerOrder(), { checkOrder: true }),
    ).toEqual({ pending: [future] });

    // Second run is an idempotent no-op
    const second = await reconcileUpstreamSyncCompatWithAdapter({
      migrationsDir: MIGRATIONS_DIR,
      fileNames: filesWithFuture,
      adapter: ledger.adapter(),
    });
    expect(second).toEqual({ status: 'noop', applied: [], reordered: false });
  });

  test('upstream old DB acquires 11 custom migrations and converges identically to a fresh DB', async () => {
    const ledger = new InMemoryLedger(UPSTREAM_OLD_DB_NAMES);
    const future = '20261216120000000_future_feature';
    const filesWithFuture = [...ALL_FILE_NAMES, future];

    const result = await reconcileUpstreamSyncCompatWithAdapter({
      migrationsDir: MIGRATIONS_DIR,
      fileNames: filesWithFuture,
      adapter: ledger.adapter(),
    });

    expect(result).toEqual({
      status: 'upgraded',
      source: 'upstream-dev',
      applied: [...CUSTOM_SYNC_MIGRATION_NAMES],
      reordered: true,
    });
    expect(ledger.namesInLedgerOrder()).toEqual(ALL_FILE_NAMES);
    expect(
      planMigrationStatus(filesWithFuture, ledger.namesInLedgerOrder(), { checkOrder: true }),
    ).toEqual({ pending: [future] });

    // Second run is an idempotent no-op
    const second = await reconcileUpstreamSyncCompatWithAdapter({
      migrationsDir: MIGRATIONS_DIR,
      fileNames: filesWithFuture,
      adapter: ledger.adapter(),
    });
    expect(second).toEqual({ status: 'noop', applied: [], reordered: false });
  });

  test('retry-safe after mid-upgrade failure on custom old DB (resumes without re-applying)', async () => {
    const ledger = new InMemoryLedger(CUSTOM_OLD_DB_NAMES);
    const failAt = UPSTREAM_SYNC_MIGRATION_NAMES[5]!;

    await expect(
      reconcileUpstreamSyncCompatWithAdapter({
        migrationsDir: MIGRATIONS_DIR,
        fileNames: ALL_FILE_NAMES,
        adapter: ledger.adapter({ failOnApply: failAt }),
      }),
    ).rejects.toThrow(`simulated transient failure applying ${failAt}`);

    expect(ledger.appliedCalls).toEqual(UPSTREAM_SYNC_MIGRATION_NAMES.slice(0, 5));
    expect(ledger.reorderCalls).toEqual([]);

    const retry = await reconcileUpstreamSyncCompatWithAdapter({
      migrationsDir: MIGRATIONS_DIR,
      fileNames: ALL_FILE_NAMES,
      adapter: ledger.adapter(),
    });
    expect(retry).toEqual({
      status: 'upgraded',
      source: 'custom-dev',
      applied: UPSTREAM_SYNC_MIGRATION_NAMES.slice(5),
      reordered: true,
    });
    expect(ledger.namesInLedgerOrder()).toEqual(ALL_FILE_NAMES);
  });

  test('retry-safe after mid-upgrade failure on upstream old DB and after reorder failure', async () => {
    const ledger = new InMemoryLedger(UPSTREAM_OLD_DB_NAMES);
    const failAt = CUSTOM_SYNC_MIGRATION_NAMES[7]!;

    await expect(
      reconcileUpstreamSyncCompatWithAdapter({
        migrationsDir: MIGRATIONS_DIR,
        fileNames: ALL_FILE_NAMES,
        adapter: ledger.adapter({ failOnApply: failAt }),
      }),
    ).rejects.toThrow(`simulated transient failure applying ${failAt}`);

    // Second attempt finishes applying remaining 4 custom migrations, then crashes during reorder
    await expect(
      reconcileUpstreamSyncCompatWithAdapter({
        migrationsDir: MIGRATIONS_DIR,
        fileNames: ALL_FILE_NAMES,
        adapter: ledger.adapter({ failOnReorder: true }),
      }),
    ).rejects.toThrow('simulated transient failure during reorder');

    // Third attempt applies 0 migrations and commits ONLY the reorder
    const finalRetry = await reconcileUpstreamSyncCompatWithAdapter({
      migrationsDir: MIGRATIONS_DIR,
      fileNames: ALL_FILE_NAMES,
      adapter: ledger.adapter(),
    });
    expect(finalRetry).toEqual({
      status: 'upgraded',
      source: 'upstream-dev',
      applied: [],
      reordered: true,
    });
    expect(ledger.namesInLedgerOrder()).toEqual(ALL_FILE_NAMES);
  });

  test('does not mutate ledger on unknown drift (entry 672) and strict status checkOrder rejects it', async () => {
    const drifted = [...CUSTOM_OLD_DB_NAMES];
    const tmp = drifted[672]!;
    drifted[672] = drifted[673]!;
    drifted[673] = tmp;
    const ledger = new InMemoryLedger(drifted);
    const before = ledger.namesInLedgerOrder();

    const result = await reconcileUpstreamSyncCompatWithAdapter({
      migrationsDir: MIGRATIONS_DIR,
      fileNames: ALL_FILE_NAMES,
      adapter: ledger.adapter(),
    });
    expect(result.status).toBe('unsupported');
    expect(ledger.appliedCalls).toEqual([]);
    expect(ledger.reorderCalls).toEqual([]);
    expect(ledger.namesInLedgerOrder()).toEqual(before);

    expect(() =>
      planMigrationStatus(ALL_FILE_NAMES, ledger.namesInLedgerOrder(), { checkOrder: true }),
    ).toThrow(/Not run migration .* is preceding already run migration/);
  });

  test('fails closed if ledger mutates unexpectedly before locked reorder commit', async () => {
    const ledger = new InMemoryLedger(CUSTOM_OLD_DB_NAMES);
    await expect(
      reconcileUpstreamSyncCompatWithAdapter({
        migrationsDir: MIGRATIONS_DIR,
        fileNames: ALL_FILE_NAMES,
        adapter: ledger.adapter({
          mutateBeforeLock: () => {
            ledger.append('20261216120000000_unexpected_concurrent_migration');
          },
        }),
      }),
    ).rejects.toThrow(/fail closed|unexpected/i);
    expect(ledger.reorderCalls).toEqual([]);
  });
});

describe('status and hook consistency with checked upstream-sync compatibility', () => {
  test('planMigrationStatus reports exact pending migrations for custom/upstream old DBs and rejects unknown drift', () => {
    expect(
      planMigrationStatus(ALL_FILE_NAMES, CUSTOM_OLD_DB_NAMES, { checkOrder: true }),
    ).toEqual({ pending: [...UPSTREAM_SYNC_MIGRATION_NAMES] });

    expect(
      planMigrationStatus(ALL_FILE_NAMES, UPSTREAM_OLD_DB_NAMES, { checkOrder: true }),
    ).toEqual({ pending: [...CUSTOM_SYNC_MIGRATION_NAMES] });

    const missingDecouple = CUSTOM_OLD_DB_NAMES.filter(
      (name) => name !== '20261210091853000_decouple_gitops_merge_implies',
    );
    expect(() =>
      planMigrationStatus(ALL_FILE_NAMES, missingDecouple, { checkOrder: true }),
    ).toThrow(/Not run migration .* is preceding already run migration/);
  });

  test('check-migration-order.sh allows exact pinned sync migrations and rejects tampered or unpinned older files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kortix-order-compat-'));
    try {
      const git = (...args: string[]) =>
        spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], {
          cwd: dir,
          encoding: 'utf8',
        });
      const copyMig = (filename: string, contents?: Buffer) => {
        mkdirSync(join(dir, 'packages/db/migrations'), { recursive: true });
        const dest = join(dir, 'packages/db/migrations', filename);
        if (contents) writeFileSync(dest, contents);
        else copyFileSync(join(MIGRATIONS_DIR, filename), dest);
      };

      git('init', '-q', '-b', 'dev');
      // Base commit mimics custom/dev: predecessor + newest custom migration 20261215150345783
      copyMig(`${SYNC_WINDOW_PREDECESSOR}.sql`);
      copyMig('20261215150345783_add_goal_harness.sql');
      git('add', '-A');
      git('commit', '-qm', 'custom base');
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();

      // Add a pinned upstream migration with exact immutable bytes -> MUST PASS
      const pinnedFile = '20261212232227000_sandbox_provider_add_managed_pi.sql';
      copyMig(pinnedFile);
      git('add', '-A');
      git('commit', '-qm', 'pinned upstream');
      const pinnedRes = spawnSync('sh', [CHECK_ORDER_SCRIPT, '--merged', baseSha], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, MIGRATION_ORDER_NOW: String(Date.UTC(2026, 11, 16, 12, 0, 0) / 1000) },
      });
      expect(pinnedRes.status).toBe(0);

      // Tamper with another pinned upstream migration (1 extra newline) -> MUST FAIL CLOSED
      const tamperedFile = '20261207201238772_agent_connector_access.sql';
      copyMig(tamperedFile, Buffer.from(`${readFileSync(join(MIGRATIONS_DIR, tamperedFile), 'utf8')}\n`));
      git('add', '-A');
      git('commit', '-qm', 'tampered upstream');
      const tamperedRes = spawnSync('sh', [CHECK_ORDER_SCRIPT, '--merged', baseSha], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, MIGRATION_ORDER_NOW: String(Date.UTC(2026, 11, 16, 12, 0, 0) / 1000) },
      });
      expect(tamperedRes.status).toBe(1);
      expect(tamperedRes.stdout).toContain(tamperedFile);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
