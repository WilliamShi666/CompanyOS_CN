import { join } from 'node:path';
import { migrationNamesInRunOrder } from './migration-status';
import {
  CUSTOM_SYNC_MIGRATION_NAMES,
  UPSTREAM_SYNC_MIGRATION_NAMES,
} from './upstream-sync-ledger-compat';

export const MIGRATIONS_DIR = join(import.meta.dir, '..', 'migrations');
export const ALL_FILE_NAMES = migrationNamesInRunOrder(MIGRATIONS_DIR);

// The two historical ledgers predate all migrations after the last fork-specific file.
// Only the normal migration runner applies those files, after the ledgers converge.
const end = ALL_FILE_NAMES.indexOf(CUSTOM_SYNC_MIGRATION_NAMES.at(-1)!);
export const SYNC_PREFIX = ALL_FILE_NAMES.slice(0, end + 1);
export const AFTER_SYNC = ALL_FILE_NAMES.slice(end + 1);
export const CUSTOM_OLD_DB_NAMES = SYNC_PREFIX.filter((name) => !UPSTREAM_SYNC_MIGRATION_NAMES.includes(name));
export const UPSTREAM_OLD_DB_NAMES = SYNC_PREFIX.filter((name) => !CUSTOM_SYNC_MIGRATION_NAMES.includes(name));
