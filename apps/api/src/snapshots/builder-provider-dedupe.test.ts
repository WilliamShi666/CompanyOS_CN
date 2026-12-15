import { expect, test } from 'bun:test';
import {
  backgroundBuildKey,
  buildLogProviderCandidates,
  resolveCnE2bExternalTemplateId,
  shouldReconcileProviderState,
  waitForProviderBuild,
} from './builder';

test('background snapshot build dedup is provider-qualified', () => {
  expect(backgroundBuildKey('platinum', 'kortix-default-abc')).toBe(
    'platinum:kortix-default-abc',
  );
  expect(backgroundBuildKey('platinum', 'kortix-default-abc')).not.toBe(
    backgroundBuildKey('platinum', 'kortix-default-def'),
  );
});

test('new snapshot build logs reconcile only against their recorded provider', () => {
  expect(buildLogProviderCandidates(
    { source: 'background', slug: 'default-warm', provider: 'platinum' },
    ['platinum'],
  )).toEqual(['platinum']);
});

test('a build log recorded on a provider that is not allowed stays unattributed', () => {
  // A row from a removed provider (Daytona, since removed) is never reconciled
  // against whichever provider happens to be enabled today.
  expect(buildLogProviderCandidates(
    { source: 'background', slug: 'default-warm', provider: 'daytona' },
    ['platinum'],
  )).toEqual([]);
});

test('historical and unknown build logs remain unattributed', () => {
  expect(buildLogProviderCandidates(
    { source: 'background', slug: 'default-warm' },
    ['platinum'],
  )).toEqual([]);
  expect(buildLogProviderCandidates(
    { source: 'manual', provider: 'managed' },
    ['platinum'],
  )).toEqual([]);
  expect(buildLogProviderCandidates(null, ['platinum'])).toEqual([]);
});

test('project reconciliation never turns an observation outage into a rebuild', () => {
  expect(shouldReconcileProviderState('unknown')).toBe(false);
  expect(shouldReconcileProviderState('active')).toBe(false);
  expect(shouldReconcileProviderState('building')).toBe(false);
  expect(shouldReconcileProviderState('removing')).toBe(false);
  expect(shouldReconcileProviderState('missing')).toBe(true);
  expect(shouldReconcileProviderState('build_failed')).toBe(true);
});

test('a second replica waits for an existing provider build instead of starting a duplicate', async () => {
  const states = ['building', 'building', 'active'] as const;
  let index = 0;
  const result = await waitForProviderBuild(
    { getSnapshotState: async () => states[Math.min(index++, states.length - 1)] },
    'kortix-default-current',
    { timeoutMs: 100, pollMs: 0 },
  );
  expect(result).toBe('active');
});

test('a provider build that never settles remains building and is never duplicated', async () => {
  const result = await waitForProviderBuild(
    { getSnapshotState: async () => 'building' },
    'kortix-default-current',
    { timeoutMs: 0, pollMs: 0 },
  );
  expect(result).toBe('building');
});

test('cn-e2b warm boots resolve an adopted project template through its provider alias', async () => {
  const calls: string[] = [];
  const externalTemplateId = await resolveCnE2bExternalTemplateId(
    {
      id: 'cn-e2b',
      getSnapshotExternalId: async (name) => {
        calls.push(name);
        return name === 'kortix-synthetic-e2b' ? 'tpl-synth-default-001' : null;
      },
    },
    'kortix-tpl-builders-abc123',
    {
      adoptedTemplates: {
        'cn-e2b': {
          snapshotName: 'kortix-tpl-builders-abc123',
          templateName: 'kortix-synthetic-e2b',
        },
      },
    },
  );

  expect(externalTemplateId).toBe('tpl-synth-default-001');
  expect(calls).toEqual(['kortix-synthetic-e2b']);
});

test('cn-e2b falls back to the internal snapshot name when an adopted alias no longer resolves', async () => {
  const calls: string[] = [];
  const externalTemplateId = await resolveCnE2bExternalTemplateId(
    {
      id: 'cn-e2b',
      getSnapshotExternalId: async (name) => {
        calls.push(name);
        return name === 'kortix-tpl-builders-abc123' ? 'tpl-internal' : null;
      },
    },
    'kortix-tpl-builders-abc123',
    {
      adoptedTemplates: {
        'cn-e2b': {
          snapshotName: 'kortix-tpl-builders-abc123',
          templateName: 'kortix-synthetic-e2b',
        },
      },
    },
  );

  expect(externalTemplateId).toBe('tpl-internal');
  expect(calls).toEqual(['kortix-synthetic-e2b', 'kortix-tpl-builders-abc123']);
});
