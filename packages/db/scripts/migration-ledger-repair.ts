import type pg from 'pg';
import {
  LEDGER_TABLE,
  ledgerExists,
  renameMigration,
  reorderMigration,
  reorderMigrationsBefore,
  withLedgerLock,
} from './migration-ledger';
import { withClient } from '../src/with-client';
import { verifyMigrationChecksum } from './ledger-repair';
import { migrationNamesInDirectory } from './migration-files';

const CONNECTOR_POLICY_MIGRATION = {
  // Historical migration identity. The cutover migration runs later and must
  // never rewrite this filename or its ledger row.
  name: '20260729215216867_executor_policy_arg_conditions',
  filename: '20260729215216867_executor_policy_arg_conditions.sql',
  sha256: 'd2e803a5957df0740fb348f93bab2b5f06609ed2f1c1b9cf8592c634d68066e4',
} as const;

const SANDBOX_DEADLINE_RENAMES = [
  {
    legacyName: '20260729181733802_sandbox_deadline',
    currentName: '20260730000452547_sandbox_deadline',
    filename: '20260730000452547_sandbox_deadline.sql',
    sha256: '9230a593b5dad5d7e405b0271725f0dfaa09f98f7002a171d8edcdd4d00af392',
  },
  {
    legacyName: '20260729181804675_sandbox_deadline_index.concurrent',
    currentName: '20260730000452600_sandbox_deadline_index.concurrent',
    filename: '20260730000452600_sandbox_deadline_index.concurrent.ts',
    sha256: '3904ab96efd91f084296ee70a409b76407a36bf1a82859018e44496cc694c2b5',
  },
] as const;

const APP_ACCESS_RENAMES = [
  {
    legacyName: '20260807192000000_add_app_access_control',
    currentName: '20260807211250000_add_app_access_control',
    filename: '20260807211250000_add_app_access_control.sql',
    sha256: '1b02daebaac39a3d28875a0eda09e7d6b41ac44467deaca07d0499f170685ba1',
  },
  {
    legacyName: '20260807192000001_validate_app_access_constraints',
    currentName: '20260807211250001_validate_app_access_constraints',
    filename: '20260807211250001_validate_app_access_constraints.sql',
    sha256: 'eea55922e9601402ed621946151a6afc13c3cd0870d4606d9bfa987c8c43c514',
  },
] as const;

const MIGRATION_RENAMES = [...SANDBOX_DEADLINE_RENAMES, ...APP_ACCESS_RENAMES] as const;

/**
 * The custom harness branch committed this block on 2026-12-01, but the
 * upstream humanoid block below was not merged into that branch until 2026-12-08.
 * A dev database therefore applied `project_sessions_harness` first, then the
 * older-named humanoid/artifact/session migrations. They are all applied, so
 * only their ledger order is wrong; deleting any row would incorrectly re-run
 * migrations that include non-idempotent DDL.
 */
const LATE_APPLIED_HUMANOID_PERIOD = [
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

const HUMAN_OID_ORDER_ANCHOR = '20261201000100000_project_sessions_harness';

const LATE_APPLIED_CN_E2B_PROVIDER = [
  '20261206061242676_add_cn_e2b_sandbox_provider',
  '20261206073040577_add_object_drive_storage',
] as const;

const CN_E2B_ORDER_ANCHOR = '20261206182940484_sandbox_provider_default_platinum';
const CN_E2B_DISPLACED_PREDECESSOR = '20261205164720003_session_browser_open_run_unique.concurrent';

export interface MigrationLedgerRow {
  name: string;
  runOn: Date;
}

interface MigrationLedgerRepairPlan {
  connectorMigrationIsMissing: boolean;
  legacyRunOn: Date | null;
  renames: Array<{ legacyName: string; currentName: string }>;
}

export interface LateAppliedMigrationOrderRepair {
  reorders: Array<{
    migrationNames: string[];
    beforeName: string;
    beforeRunOn: Date;
  }>;
}

/**
 * Exact-match planner for the known 2026-12-08 custom/dev merge skew. It only
 * fires when each complete block is already applied and the ledger proves that
 * the custom-branch rows were applied ahead of their upstream predecessors.
 */
export function planLateAppliedMigrationOrderRepair(
  rows: MigrationLedgerRow[],
): LateAppliedMigrationOrderRepair | null {
  const reorders: LateAppliedMigrationOrderRepair['reorders'] = [];
  const addReorder = (
    migrationNames: readonly string[],
    beforeName: string,
    shouldMove: boolean,
  ) => {
    const beforeIndex = rows.findIndex(({ name }) => name === beforeName);
    if (!shouldMove || beforeIndex === -1) return;
    reorders.push({
      migrationNames: [...migrationNames],
      beforeName,
      beforeRunOn: rows[beforeIndex]!.runOn,
    });
  };

  const firstBlockIndex = rows.findIndex(({ name }) => name === LATE_APPLIED_HUMANOID_PERIOD[0]);
  const humanoidBlock = rows.slice(
    firstBlockIndex,
    firstBlockIndex + LATE_APPLIED_HUMANOID_PERIOD.length,
  );
  if (
    firstBlockIndex !== -1 &&
    humanoidBlock.length === LATE_APPLIED_HUMANOID_PERIOD.length &&
    humanoidBlock.every(({ name }, index) => name === LATE_APPLIED_HUMANOID_PERIOD[index])
  ) {
    const harnessIndex = rows.findIndex(({ name }) => name === HUMAN_OID_ORDER_ANCHOR);
    addReorder(
      LATE_APPLIED_HUMANOID_PERIOD,
      HUMAN_OID_ORDER_ANCHOR,
      harnessIndex !== -1 && harnessIndex < firstBlockIndex,
    );
  }

  const providerBlockIndex = rows.findIndex(
    ({ name }) => name === LATE_APPLIED_CN_E2B_PROVIDER[0],
  );
  const providerBlock = rows.slice(
    providerBlockIndex,
    providerBlockIndex + LATE_APPLIED_CN_E2B_PROVIDER.length,
  );
  if (
    providerBlockIndex !== -1 &&
    providerBlock.length === LATE_APPLIED_CN_E2B_PROVIDER.length &&
    providerBlock.every(({ name }, index) => name === LATE_APPLIED_CN_E2B_PROVIDER[index])
  ) {
    const anchorIndex = rows.findIndex(({ name }) => name === CN_E2B_ORDER_ANCHOR);
    const displacedIndex = rows.findIndex(
      ({ name }) => name === CN_E2B_DISPLACED_PREDECESSOR,
    );
    addReorder(
      LATE_APPLIED_CN_E2B_PROVIDER,
      CN_E2B_ORDER_ANCHOR,
      anchorIndex > providerBlockIndex + LATE_APPLIED_CN_E2B_PROVIDER.length &&
        displacedIndex > providerBlockIndex + LATE_APPLIED_CN_E2B_PROVIDER.length - 1,
    );
  }

  return reorders.length > 0 ? { reorders } : null;
}

export function planMigrationLedgerRepair(
  rows: MigrationLedgerRow[],
): MigrationLedgerRepairPlan | null {
  const byName = new Map(rows.map((row) => [row.name, row]));
  const renames = MIGRATION_RENAMES.filter(({ legacyName }) => byName.has(legacyName)).map(
    ({ legacyName, currentName }) => ({ legacyName, currentName }),
  );

  if (renames.length === 0) return null;

  for (const rename of MIGRATION_RENAMES) {
    if (byName.has(rename.legacyName) && byName.has(rename.currentName)) {
      throw new Error(
        `Migration ledger contains both ${rename.legacyName} and ${rename.currentName}.`,
      );
    }
  }

  if (
    byName.has(SANDBOX_DEADLINE_RENAMES[1].legacyName) &&
    !byName.has(SANDBOX_DEADLINE_RENAMES[0].legacyName)
  ) {
    throw new Error(
      'Migration ledger contains the legacy deadline index without its table migration.',
    );
  }

  const deadlineRunOns = SANDBOX_DEADLINE_RENAMES
    .filter(({ legacyName }) => byName.has(legacyName))
    .map(({ legacyName }) => byName.get(legacyName)?.runOn)
    .filter((runOn): runOn is Date => runOn instanceof Date);
  const legacyRunOn =
    deadlineRunOns.length > 0
      ? deadlineRunOns.reduce((earliest, runOn) => (runOn < earliest ? runOn : earliest))
      : null;

  return {
    connectorMigrationIsMissing:
      deadlineRunOns.length > 0 && !byName.has(CONNECTOR_POLICY_MIGRATION.name),
    legacyRunOn,
    renames,
  };
}

function verifyRepairArtifacts(migrationsDir: string): void {
  for (const artifact of [CONNECTOR_POLICY_MIGRATION, ...MIGRATION_RENAMES]) {
    verifyMigrationChecksum(migrationsDir, artifact);
  }

  const files = new Set(migrationNamesInDirectory(migrationsDir));
  for (const name of [
    HUMAN_OID_ORDER_ANCHOR,
    ...LATE_APPLIED_HUMANOID_PERIOD,
    CN_E2B_ORDER_ANCHOR,
    ...LATE_APPLIED_CN_E2B_PROVIDER,
    CN_E2B_DISPLACED_PREDECESSOR,
  ]) {
    if (!files.has(name)) {
      throw new Error(`Migration ledger order repair is missing ${name}.`);
    }
  }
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

async function inspectRepairPlan(databaseUrl: string): Promise<MigrationLedgerRepairPlan | null> {
  return withClient(databaseUrl, async (client) => {
    return planMigrationLedgerRepair(await readLedgerRows(client));
  });
}

async function inspectOrderRepairPlan(
  databaseUrl: string,
): Promise<LateAppliedMigrationOrderRepair | null> {
  return withClient(databaseUrl, async (client) => {
    return planLateAppliedMigrationOrderRepair(await readLedgerRows(client));
  });
}

async function reconcileRepairPlan(databaseUrl: string): Promise<boolean> {
  return withLedgerLock(databaseUrl, false, async (client) => {
    const rows = await readLedgerRows(client);
    const plan = planMigrationLedgerRepair(rows);
    const orderRepair = planLateAppliedMigrationOrderRepair(rows);
    if (!plan && !orderRepair) return false;
    if (plan?.connectorMigrationIsMissing) {
      throw new Error(
        `Migration ledger repair requires ${CONNECTOR_POLICY_MIGRATION.name} to be applied first.`,
      );
    }

    for (const { legacyName, currentName } of plan?.renames ?? []) {
      if ((await renameMigration(client, legacyName, currentName)) !== 1) {
        throw new Error(`Migration ledger repair could not rename ${legacyName}.`);
      }
    }

    if (plan?.legacyRunOn) {
      if (
        (await reorderMigration(client, CONNECTOR_POLICY_MIGRATION.name, plan.legacyRunOn.toISOString())) !== 1
      ) {
        throw new Error(
          `Migration ledger repair could not reorder ${CONNECTOR_POLICY_MIGRATION.name}.`,
        );
      }
    }

    for (const reorder of orderRepair?.reorders ?? []) {
      const updated = await reorderMigrationsBefore(
        client,
        reorder.migrationNames,
        reorder.beforeRunOn.toISOString(),
      );
      if (updated !== reorder.migrationNames.length) {
        throw new Error(
          `Migration ledger order repair updated ${updated ?? 0}/${reorder.migrationNames.length} rows.`,
        );
      }
    }

    return true;
  });
}

export async function repairMigrationLedger(options: {
  databaseUrl: string;
  migrationsDir: string;
  applyConnectorMigration: () => Promise<void>;
}): Promise<boolean> {
  const initialPlan = await inspectRepairPlan(options.databaseUrl);
  const initialOrderRepair = await inspectOrderRepairPlan(options.databaseUrl);
  if (!initialPlan && !initialOrderRepair) return false;

  verifyRepairArtifacts(options.migrationsDir);
  if (initialPlan?.connectorMigrationIsMissing) {
    await options.applyConnectorMigration();
  }

  return reconcileRepairPlan(options.databaseUrl);
}

export const migrationLedgerRepairConnectorName = CONNECTOR_POLICY_MIGRATION.name;
