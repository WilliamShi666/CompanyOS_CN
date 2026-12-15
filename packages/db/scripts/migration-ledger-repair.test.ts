import { describe, expect, test } from 'bun:test';
import {
  type MigrationLedgerRow,
  planLateAppliedMigrationOrderRepair,
  planMigrationLedgerRepair,
} from './migration-ledger-repair';

const LEGACY_SQL = '20260729181733802_sandbox_deadline';
const LEGACY_INDEX = '20260729181804675_sandbox_deadline_index.concurrent';
const CURRENT_SQL = '20260730000452547_sandbox_deadline';
const CONNECTOR = '20260729215216867_executor_policy_arg_conditions';
const LEGACY_APP_ACCESS = '20260807192000000_add_app_access_control';
const LEGACY_APP_ACCESS_VALIDATE = '20260807192000001_validate_app_access_constraints';
const RUN_ON = new Date('2026-07-29T16:46:37.325Z');
const LATE_APPLIED_GROUP = [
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
const HARNESS = '20261201000100000_project_sessions_harness';
const CN_E2B_GROUP = [
  '20261206061242676_add_cn_e2b_sandbox_provider',
  '20261206073040577_add_object_drive_storage',
] as const;
const CN_E2B_ANCHOR = '20261206182940484_sandbox_provider_default_platinum';
const CN_E2B_DISPLACED_PREDECESSOR =
  '20261205164720003_session_browser_open_run_unique.concurrent';

function row(name: string, runOn = RUN_ON): MigrationLedgerRow {
  return { name, runOn };
}

describe('planMigrationLedgerRepair', () => {
  test('does nothing for a fresh or already-repaired ledger', () => {
    expect(planMigrationLedgerRepair([])).toBeNull();
    expect(planMigrationLedgerRepair([row(CONNECTOR), row(CURRENT_SQL)])).toBeNull();
  });

  test('plans the dev repair and identifies the missing connector migration', () => {
    const plan = planMigrationLedgerRepair([
      row(LEGACY_SQL),
      row(LEGACY_INDEX, new Date('2026-07-29T16:46:39.752Z')),
    ]);

    expect(plan).toEqual({
      connectorMigrationIsMissing: true,
      legacyRunOn: RUN_ON,
      renames: [
        { legacyName: LEGACY_SQL, currentName: CURRENT_SQL },
        {
          legacyName: LEGACY_INDEX,
          currentName: '20260730000452600_sandbox_deadline_index.concurrent',
        },
      ],
    });
  });

  test('does not reapply a connector migration that already exists', () => {
    const plan = planMigrationLedgerRepair([row(CONNECTOR), row(LEGACY_SQL)]);

    expect(plan?.connectorMigrationIsMissing).toBe(false);
    expect(plan?.renames).toEqual([{ legacyName: LEGACY_SQL, currentName: CURRENT_SQL }]);
  });

  test('maps the applied app-access filenames without requiring connector repair', () => {
    const plan = planMigrationLedgerRepair([
      row(LEGACY_APP_ACCESS),
      row(LEGACY_APP_ACCESS_VALIDATE),
    ]);

    expect(plan).toEqual({
      connectorMigrationIsMissing: false,
      legacyRunOn: null,
      renames: [
        {
          legacyName: LEGACY_APP_ACCESS,
          currentName: '20260807211250000_add_app_access_control',
        },
        {
          legacyName: LEGACY_APP_ACCESS_VALIDATE,
          currentName: '20260807211250001_validate_app_access_constraints',
        },
      ],
    });
  });

  test('rejects a ledger that contains both names for one migration', () => {
    expect(() => planMigrationLedgerRepair([row(LEGACY_SQL), row(CURRENT_SQL)])).toThrow(
      'contains both',
    );
  });

  test('rejects a legacy index without its table migration', () => {
    expect(() => planMigrationLedgerRepair([row(LEGACY_INDEX)])).toThrow(
      'without its table migration',
    );
  });
});

describe('planLateAppliedMigrationOrderRepair', () => {
  test('reorders both known late-applied blocks', () => {
    const harnessRunOn = new Date('2026-12-06T12:10:20.287Z');
    const laterRunOn = new Date('2026-12-08T07:18:48.440Z');
    const providerRunOn = new Date('2026-12-06T12:10:20.338Z');
    const providerAnchorRunOn = new Date('2026-12-08T07:18:49.591Z');
    const plan = planLateAppliedMigrationOrderRepair([
      row(HARNESS, harnessRunOn),
      ...CN_E2B_GROUP.map((name) => row(name, providerRunOn)),
      ...LATE_APPLIED_GROUP.map((name) => row(name, laterRunOn)),
      row(CN_E2B_DISPLACED_PREDECESSOR, new Date('2026-12-08T07:18:49.589Z')),
      row(CN_E2B_ANCHOR, providerAnchorRunOn),
    ]);

    expect(plan).toEqual({
      reorders: [
        {
          migrationNames: [...LATE_APPLIED_GROUP],
          beforeName: HARNESS,
          beforeRunOn: harnessRunOn,
        },
        {
          migrationNames: [...CN_E2B_GROUP],
          beforeName: CN_E2B_ANCHOR,
          beforeRunOn: providerAnchorRunOn,
        },
      ],
    });
  });

  test('does nothing when both blocks are already in canonical order', () => {
    const harnessRunOn = new Date('2026-12-06T12:10:20.287Z');
    expect(
      planLateAppliedMigrationOrderRepair([
        row(CN_E2B_DISPLACED_PREDECESSOR),
        ...CN_E2B_GROUP.map((name) => row(name)),
        row(CN_E2B_ANCHOR),
        ...LATE_APPLIED_GROUP.map((name) => row(name)),
        row(HARNESS, harnessRunOn),
      ]),
    ).toBeNull();
  });

  test('does nothing when the block is incomplete or the anchor is absent', () => {
    expect(
      planLateAppliedMigrationOrderRepair([
        row(HARNESS),
        ...LATE_APPLIED_GROUP.slice(0, -1).map((name) => row(name)),
      ]),
    ).toBeNull();
    expect(planLateAppliedMigrationOrderRepair(LATE_APPLIED_GROUP.map((name) => row(name)))).toBeNull();
  });
});
