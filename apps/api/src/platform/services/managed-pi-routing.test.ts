import { describe, expect, test } from 'bun:test';
import {
  evaluateManagedPiEligibility,
  isManagedPiEligible,
  type ManagedPiEligibilityInput,
} from './managed-pi-routing';
import { startWorkspaceVolume } from './workspace-volume';
import { isDriveSyncBox } from '../../drives/sync';
import { PROVIDER_STATIC_CAPABILITIES, providerHasStableEgressIp } from '../providers/contract';
import { ManagedPiProvider } from '../providers/managed-pi/provider';
import { getProviderComputeRateCard } from '../providers/compute-rates';

function eligibleBase(overrides: Partial<ManagedPiEligibilityInput> = {}): ManagedPiEligibilityInput {
  return {
    projectMetadata: { experimental: { managed_pi: true } },
    harness: 'pi',
    harnessOptions: null,
    euBoundary: false,
    network: null,
    requestedProvider: null,
    projectPin: null,
    sandboxSlug: 'default',
    platformMetaAgent: false,
    hasCustomAgent: false,
    requestedModel: null,
    isFork: false,
    hasUnsupportedFeatures: false,
    selectedRegion: null,
    allowedProviders: ['platinum', 'cn-e2b'],
    managedPiAvailable: true,
    managedPiFlagEnabled: true,
    isProviderEnabled: (p) => p === 'platinum' || p === 'cn-e2b',
    ...overrides,
  };
}

describe('evaluateManagedPiEligibility', () => {
  test('allows opted-in plain pi session with no custom features or pins', () => {
    expect(evaluateManagedPiEligibility(eligibleBase())).toEqual({ eligible: true });
    expect(isManagedPiEligible(eligibleBase())).toBe(true);
    expect(evaluateManagedPiEligibility(eligibleBase({ harnessOptions: {} }))).toEqual({ eligible: true });
    expect(evaluateManagedPiEligibility(eligibleBase({ harnessOptions: { foo: undefined } }))).toEqual({ eligible: true });
  });

  test('defaults OFF when managed_pi flag is disabled or kill switch / config unavailable', () => {
    expect(evaluateManagedPiEligibility(eligibleBase({ managedPiFlagEnabled: false }))).toEqual({
      eligible: false,
      reason: 'flag_disabled',
    });
    expect(evaluateManagedPiEligibility(eligibleBase({ managedPiAvailable: false }))).toEqual({
      eligible: false,
      reason: 'unavailable',
    });
    expect(isManagedPiEligible(eligibleBase({ managedPiFlagEnabled: false }))).toBe(false);
  });

  test('allows ONLY plain pi harness among all 6 harnesses', () => {
    expect(evaluateManagedPiEligibility(eligibleBase({ harness: 'pi' }))).toEqual({ eligible: true });
    for (const harness of ['pi-minimal', 'claude-code', 'codex', 'deepseek-harness', 'hermes']) {
      expect(evaluateManagedPiEligibility(eligibleBase({ harness }))).toEqual({
        eligible: false,
        reason: 'unsupported_harness',
      });
    }
  });

  test('rejects non-empty harness options so full kortixd handles them', () => {
    expect(
      evaluateManagedPiEligibility(eligibleBase({ harnessOptions: { subagent_isolation: 'strict' } })),
    ).toEqual({ eligible: false, reason: 'custom_harness_options' });
  });

  test('respects EU data boundary, explicit provider, enabled project pin, and domestic cn-e2b-only deployments', () => {
    expect(evaluateManagedPiEligibility(eligibleBase({ euBoundary: true }))).toEqual({
      eligible: false,
      reason: 'eu_data_boundary',
    });
    expect(evaluateManagedPiEligibility(eligibleBase({ requestedProvider: 'platinum' }))).toEqual({
      eligible: false,
      reason: 'explicit_provider',
    });
    expect(evaluateManagedPiEligibility(eligibleBase({ requestedProvider: 'cn-e2b' }))).toEqual({
      eligible: false,
      reason: 'explicit_provider',
    });
    expect(evaluateManagedPiEligibility(eligibleBase({ projectPin: 'cn-e2b' }))).toEqual({
      eligible: false,
      reason: 'project_pin',
    });
    expect(evaluateManagedPiEligibility(eligibleBase({ projectPin: 'platinum' }))).toEqual({
      eligible: false,
      reason: 'project_pin',
    });
    // Stale/disabled pin (e.g. removed Daytona) is ignored, matching resolveSessionProvider.
    expect(evaluateManagedPiEligibility(eligibleBase({ projectPin: 'daytona' }))).toEqual({
      eligible: true,
    });
    // Domestic-only deployment (cn-e2b only, no platinum) never silently reroutes to Platinum Managed PI.
    expect(evaluateManagedPiEligibility(eligibleBase({ allowedProviders: ['cn-e2b'] }))).toEqual({
      eligible: false,
      reason: 'provider_not_allowed',
    });
  });

  test('respects workspace region selection and outbound network policy', () => {
    expect(evaluateManagedPiEligibility(eligibleBase({ selectedRegion: 'us-east' }))).toEqual({
      eligible: false,
      reason: 'non_default_region',
    });
    expect(evaluateManagedPiEligibility(eligibleBase({ network: { allow: ['pypi.org'] } }))).toEqual({
      eligible: false,
      reason: 'network_policy',
    });
    expect(evaluateManagedPiEligibility(eligibleBase({ network: { deny: ['10.0.0.0/8'] } }))).toEqual({
      eligible: false,
      reason: 'network_policy',
    });
    expect(
      evaluateManagedPiEligibility(eligibleBase({ network: { residential_proxy: true } })),
    ).toEqual({ eligible: false, reason: 'network_policy' });
  });

  test('blocks silent downgrade for meta agent, custom slug, custom agent, explicit model, fork, and unsupported features', () => {
    expect(evaluateManagedPiEligibility(eligibleBase({ platformMetaAgent: true }))).toEqual({
      eligible: false,
      reason: 'meta_agent',
    });
    expect(evaluateManagedPiEligibility(eligibleBase({ sandboxSlug: 'gpu-env' }))).toEqual({
      eligible: false,
      reason: 'custom_sandbox_slug',
    });
    expect(evaluateManagedPiEligibility(eligibleBase({ hasCustomAgent: true }))).toEqual({
      eligible: false,
      reason: 'custom_agent',
    });
    expect(
      evaluateManagedPiEligibility(eligibleBase({ requestedModel: 'kortix/claude-sonnet-4-6' })),
    ).toEqual({ eligible: false, reason: 'explicit_model' });
    expect(evaluateManagedPiEligibility(eligibleBase({ isFork: true }))).toEqual({
      eligible: false,
      reason: 'fork_session',
    });
    expect(evaluateManagedPiEligibility(eligibleBase({ hasUnsupportedFeatures: true }))).toEqual({
      eligible: false,
      reason: 'custom_features',
    });
  });
});

describe('provider invariants for cn-e2b, platinum, and managed_pi', () => {
  test('startWorkspaceVolume never starts a Platinum volume on cn-e2b or managed_pi', () => {
    expect(
      startWorkspaceVolume({ sessionId: 'sess-cn', provider: 'cn-e2b', location: undefined }),
    ).toBeNull();
    expect(
      startWorkspaceVolume({ sessionId: 'sess-mp', provider: 'managed_pi', location: undefined }),
    ).toBeNull();
  });

  test('isDriveSyncBox enables sync only for non-platinum, non-managed_pi boxes', () => {
    expect(isDriveSyncBox({ provider: 'cn-e2b', metadata: { driveSync: true } })).toBe(true);
    expect(isDriveSyncBox({ provider: 'platinum', metadata: { driveSync: true } })).toBe(false);
    expect(isDriveSyncBox({ provider: 'managed_pi', metadata: { driveSync: true } })).toBe(false);
  });

  test('ManagedPiProvider declares non-box capabilities matching static capabilities and compute rates', () => {
    const provider = new ManagedPiProvider();
    expect(provider.name).toBe('managed_pi');
    expect(provider.capabilities).toEqual({
      workspaceVolumes: false,
      nativeDriveMounts: false,
      liveVolumeAttach: false,
      binaryPatchSwap: false,
      appVolumes: false,
      stableEgressIp: false,
      outboundNetworkPolicy: false,
    });
    expect(PROVIDER_STATIC_CAPABILITIES.managed_pi.stableEgressIp).toBe(false);
    expect(providerHasStableEgressIp('managed_pi')).toBe(false);
    expect(providerHasStableEgressIp('cn-e2b')).toBe(false);
    expect(providerHasStableEgressIp('platinum')).toBe(true);
    expect(getProviderComputeRateCard('managed_pi')).toEqual(getProviderComputeRateCard('platinum'));
    expect(getProviderComputeRateCard('cn-e2b')).toEqual(getProviderComputeRateCard('platinum'));
  });
});
