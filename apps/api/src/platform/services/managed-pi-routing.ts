/**
 * Experimental `managed_pi` session routing and eligibility contract.
 *
 * `managed_pi` is an opt-in, experimental Platinum Managed PI runtime (default
 * OFF). It only supports plain `pi` sessions without custom features. Any
 * session that requires custom harnesses, custom harness options, explicit
 * models, named/custom agents, custom sandbox templates, attachments, drives,
 * volumes, connectors, secrets allowlists, forks, network policies, EU data
 * boundary, non-default region selection, explicit provider selection, an
 * enabled per-project provider pin (e.g. `cn-e2b` or `platinum`), or a
 * deployment that does not allow Platinum (e.g. domestic `cn-e2b`-only) MUST
 * stay on full `kortixd`.
 *
 * Existing sessions always retain their recorded `sandbox_provider` and
 * `harness`; this module only governs new session placement.
 */
import type { EnvironmentNetwork } from '@kortix/shared/sandbox';
import { config, type SandboxProviderName } from '../../config';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { resolveSessionSandboxRegion } from './sandbox-region';

const DEFAULT_SANDBOX_SLUG = 'default';

export type ManagedPiIneligibilityReason =
  | 'unavailable'
  | 'flag_disabled'
  | 'eu_data_boundary'
  | 'explicit_provider'
  | 'project_pin'
  | 'provider_not_allowed'
  | 'non_default_region'
  | 'network_policy'
  | 'unsupported_harness'
  | 'custom_harness_options'
  | 'meta_agent'
  | 'custom_sandbox_slug'
  | 'custom_agent'
  | 'explicit_model'
  | 'fork_session'
  | 'custom_features';

export interface ManagedPiEligibilityInput {
  /** Project metadata (evaluates experimental `managed_pi` flag and region choice). */
  projectMetadata: unknown;
  /** Already-resolved harness AFTER inheritance (explicit > fork > agent > parent > default 'pi'). */
  harness: string;
  /** Already-resolved harness options AFTER inheritance. Non-empty options require full kortixd. */
  harnessOptions?: Record<string, unknown> | null;
  /** True when the owning account enforces the EU data boundary. */
  euBoundary: boolean;
  /** Agent environment outbound network policy (allow / deny / residential_proxy). */
  network?: EnvironmentNetwork | null;
  /** Explicit provider requested in the session create body (e.g. 'platinum', 'cn-e2b'). */
  requestedProvider?: string | null;
  /** Per-project pinned provider (e.g. metadata.default_sandbox_provider). */
  projectPin?: string | null;
  /** Resolved sandbox template slug (non-default templates require full kortixd). */
  sandboxSlug?: string | null;
  /** True for My Kortix meta-agent sessions. */
  platformMetaAgent?: boolean;
  /** True when the session targets a custom/configured agent that Managed PI Stage 1 does not run. */
  hasCustomAgent?: boolean;
  /** Explicit or agent-configured model override (Managed PI Stage 1 cannot honor arbitrary session models). */
  requestedModel?: string | null;
  /** True when the session forks from an existing session. */
  isFork?: boolean;
  /** True when the session carries attachments, connector bindings, secrets allowlist, drive/volume mounts, runtime/initial context, or other features Managed PI cannot serve without silent downgrade. */
  hasUnsupportedFeatures?: boolean;
  /** Optional explicit workspace region (e.g. 'us-east'); non-empty blocks Managed PI. Defaults via `resolveSessionSandboxRegion(projectMetadata)`. */
  selectedRegion?: string | null;
  /** Test / DI overrides — defaults read live config and feature-flag registry. */
  allowedProviders?: readonly string[];
  managedPiAvailable?: boolean;
  managedPiFlagEnabled?: boolean;
  isProviderEnabled?: (provider: string) => boolean;
}

export type ManagedPiEligibilityResult =
  | { eligible: true }
  | { eligible: false; reason: ManagedPiIneligibilityReason };

function normalizeNonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function hasNonEmptyHarnessOptions(options: Record<string, unknown> | null | undefined): boolean {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return false;
  for (const key of Object.keys(options)) {
    if (options[key] !== undefined) return true;
  }
  return false;
}

function hasRestrictedNetwork(network: EnvironmentNetwork | null | undefined): boolean {
  if (!network || typeof network !== 'object') return false;
  return (
    network.allow !== undefined ||
    network.deny !== undefined ||
    network.residential_proxy !== undefined
  );
}

/**
 * Decide whether a NEW session is eligible for the experimental `managed_pi`
 * provider. Fails closed to full `kortixd` whenever any requirement is unmet.
 */
export function evaluateManagedPiEligibility(
  input: ManagedPiEligibilityInput,
): ManagedPiEligibilityResult {
  const available = input.managedPiAvailable ?? config.isManagedPiAvailable();
  if (!available) return { eligible: false, reason: 'unavailable' };

  const flagEnabled =
    input.managedPiFlagEnabled ?? resolveFeatureFlag(input.projectMetadata, 'managed_pi');
  if (!flagEnabled) return { eligible: false, reason: 'flag_disabled' };

  if (input.euBoundary) return { eligible: false, reason: 'eu_data_boundary' };

  if (normalizeNonEmpty(input.requestedProvider)) {
    return { eligible: false, reason: 'explicit_provider' };
  }

  const allowedProviders = input.allowedProviders ?? config.ALLOWED_SANDBOX_PROVIDERS;
  const isEnabled =
    input.isProviderEnabled ??
    ((provider: string) => config.isProviderEnabled(provider as SandboxProviderName));
  const pin = normalizeNonEmpty(input.projectPin);
  // A domestic `cn-e2b` pin must NEVER fall back to Platinum Managed PI even when
  // `cn-e2b` is disabled on the deployment. A `managed_pi` pin is ignored so only
  // the feature flag and eligibility gates below can opt a session into Managed PI.
  if (pin === 'cn-e2b') {
    return { eligible: false, reason: 'project_pin' };
  }
  if (pin && pin !== 'managed_pi' && allowedProviders.includes(pin) && isEnabled(pin)) {
    return { eligible: false, reason: 'project_pin' };
  }

  if (!allowedProviders.includes('platinum')) {
    return { eligible: false, reason: 'provider_not_allowed' };
  }

  const selectedRegion =
    input.selectedRegion !== undefined
      ? normalizeNonEmpty(input.selectedRegion)
      : normalizeNonEmpty(resolveSessionSandboxRegion(input.projectMetadata));
  if (selectedRegion) {
    return { eligible: false, reason: 'non_default_region' };
  }

  if (hasRestrictedNetwork(input.network)) {
    return { eligible: false, reason: 'network_policy' };
  }

  if (input.harness !== 'pi') {
    return { eligible: false, reason: 'unsupported_harness' };
  }

  if (hasNonEmptyHarnessOptions(input.harnessOptions)) {
    return { eligible: false, reason: 'custom_harness_options' };
  }

  if (input.platformMetaAgent) {
    return { eligible: false, reason: 'meta_agent' };
  }

  const slug = normalizeNonEmpty(input.sandboxSlug);
  if (slug && slug !== DEFAULT_SANDBOX_SLUG) {
    return { eligible: false, reason: 'custom_sandbox_slug' };
  }

  if (input.hasCustomAgent) {
    return { eligible: false, reason: 'custom_agent' };
  }

  if (normalizeNonEmpty(input.requestedModel)) {
    return { eligible: false, reason: 'explicit_model' };
  }

  if (input.isFork) {
    return { eligible: false, reason: 'fork_session' };
  }

  if (input.hasUnsupportedFeatures) {
    return { eligible: false, reason: 'custom_features' };
  }

  return { eligible: true };
}

export function isManagedPiEligible(input: ManagedPiEligibilityInput): boolean {
  return evaluateManagedPiEligibility(input).eligible;
}
