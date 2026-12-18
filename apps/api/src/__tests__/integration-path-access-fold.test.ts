/**
 * Integration test (real Postgres, the real operator route, Platinum faked at
 * `fetch`): the fold of `path_access` into `config_volume` (Drive-style Access
 * Plan A8.5, decision AD5).
 *
 * A write that turns `config_volume` on stores `path_access` on with it and
 * runs its switch (the split, the seed) in the same call. A workspace whose
 * `path_access` an operator stored off stays off, and so does every
 * workspace under the kill switch `KORTIX_PATH_ACCESS=off`. Every fixture is
 * synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { CONFIG, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { KORTIX_AGENTS_RULE_ENTRY } = await import('./helpers/agent-boundary-rule');
const { KORTIX_CONNECTOR_SLUG } = await import('../iam/kortix-rules');
const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { pathAccessSeedOf } = await import('../iam/path-access');
const { resolveFeatureFlag } = await import('../feature-flags/registry');

const world = pathAccessSeedWorld('kortix-path-access-fold-');
const { operatorPut, workspaceAt, metadataOf } = world;

beforeAll(() => world.setup('integration-path-access-fold'));
afterAll(() => world.teardown());

/** A workspace on git only (config_volume off), with `path_access` stored as `stored` (absent: no choice). */
/**
 * The fixture as a workspace split before (AD91): the Kortix connector in its
 * own file. The switch then moves nothing and makes no version git lacks, so
 * a switch back off waits for no export (`flushConfigExportBeforeOff`).
 */
const CONNECTOR_FILE = `connectors/${KORTIX_CONNECTOR_SLUG}/connector.yaml`;
const SPLIT: Record<string, string> = {
  ...CONFIG,
  'kortix.yaml': CONFIG['kortix.yaml']!.replace(`connectors:\n${KORTIX_AGENTS_RULE_ENTRY}\n`, '').replace('  - agents/\n', `  - agents/\n  - ${CONNECTOR_FILE}\n`),
  [CONNECTOR_FILE]: `connectors:\n${KORTIX_AGENTS_RULE_ENTRY}\n`,
};

async function offTheVolume(stored?: boolean) {
  const w = await workspaceAt('off', SPLIT);
  await db
    .update(projects)
    .set({ metadata: { experimental: { config_volume: false, change_request_automerge: true, ...(stored === undefined ? {} : { path_access: stored }) } } })
    .where(eq(projects.projectId, w.projectId));
  return w;
}

const experimental = (metadata: unknown) => ((metadata as { experimental?: Record<string, unknown> }).experimental ?? {});

describe('the fold (A8.5): path_access is the switched state of config_volume', () => {
  test('config_volume on: path_access is stored on with it, and the switch seeded the workspace', async () => {
    const w = await offTheVolume();
    expect(await operatorPut(w.projectId, 'config_volume', true)).toMatchObject({ status: 200, body: { enabled: true } });
    const metadata = await metadataOf(w);
    expect(experimental(metadata)).toMatchObject({ config_volume: true, path_access: true });
    expect(resolveFeatureFlag(metadata, 'path_access')).toBe(true);
    expect(pathAccessSeedOf(metadata)).not.toBeNull();
  });

  test('an operator stored path_access off: config_volume on leaves it off, and nothing is seeded', async () => {
    const w = await offTheVolume(false);
    expect(await operatorPut(w.projectId, 'config_volume', true)).toMatchObject({ status: 200, body: { enabled: true } });
    const metadata = await metadataOf(w);
    expect(experimental(metadata)).toMatchObject({ config_volume: true, path_access: false });
    expect(resolveFeatureFlag(metadata, 'path_access')).toBe(false);
    expect(pathAccessSeedOf(metadata)).toBeNull();
  });

  test('the kill switch KORTIX_PATH_ACCESS=off: config_volume on stores no path_access, and nothing is seeded', async () => {
    const w = await offTheVolume();
    config.KORTIX_PATH_ACCESS = 'off';
    try {
      expect(await operatorPut(w.projectId, 'config_volume', true)).toMatchObject({ status: 200, body: { enabled: true } });
    } finally {
      config.KORTIX_PATH_ACCESS = '';
    }
    const metadata = await metadataOf(w);
    expect(experimental(metadata).path_access).toBeUndefined();
    expect(pathAccessSeedOf(metadata)).toBeNull();
  });

  test('config_volume off, then on again: path_access stays stored on and resolves on again; a second on changes nothing', async () => {
    const w = await offTheVolume();
    expect((await operatorPut(w.projectId, 'config_volume', true)).status).toBe(200);
    const seeded = pathAccessSeedOf(await metadataOf(w));
    expect((await operatorPut(w.projectId, 'config_volume', false)).status).toBe(200);
    expect(resolveFeatureFlag(await metadataOf(w), 'path_access')).toBe(false);
    expect((await operatorPut(w.projectId, 'config_volume', true)).status).toBe(200);
    expect((await operatorPut(w.projectId, 'config_volume', true)).status).toBe(200);
    const metadata = await metadataOf(w);
    expect(resolveFeatureFlag(metadata, 'path_access')).toBe(true);
    expect(pathAccessSeedOf(metadata)?.at).toBeDefined();
    expect(seeded).not.toBeNull();
  });
});
