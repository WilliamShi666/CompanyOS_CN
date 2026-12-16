import { beforeEach, describe, expect, mock, test } from 'bun:test';
import * as realBillingGate from '../../billing/services/billing-gate';
import * as realEntitlements from '../../billing/services/entitlements';
import * as realAudit from '../../shared/audit';
import * as realAgents from '../agents';
import * as realLauncherRepoAccess from './launcher-repository-access';
import * as realSessionRepoAccess from './session-repository-access';
import * as realConnectorBindings from './session-connector-bindings';
import * as realSessionVisibility from './session-visibility';
import * as realChildSessionLimit from './child-session-limit';
import * as realRuntimeContext from './session-runtime-context';
import * as realSessionSandbox from '../../platform/services/session-sandbox';
import * as realProviderBalancer from '../../platform/services/provider-balancer';
import * as realWorkspaceVolume from '../../platform/services/workspace-volume';
import * as realSandboxRegion from '../../platform/services/sandbox-region';
import * as realDataBoundary from '../../accounts/data-boundary';
import * as realDefaultModel from '../../llm-gateway/resolution/default-model';
import * as realServedManagedModels from '../../llm-gateway/models/served-managed-models';
import * as realServableCatalog from '../../llm-gateway/models/servable-catalog';
import * as realTemplates from '../../snapshots/builder';
import * as realDb from '../../shared/db';
import * as realGit from './git';
import * as realSessionLogFork from '../session-log-fork';
import { projectSessions } from '@kortix/db';
import type { LoadedAgents } from '../agents/types';
import type { DataBoundary } from '../../accounts/data-boundary';
import { config, type SandboxProviderName } from '../../config';
import {
  euBoundarySessionProvider,
  resolveSessionProvider,
  sessionProviderIsLocked,
} from './provider-precedence';
import {
  evaluateManagedPiEligibility,
  type ManagedPiEligibilityInput,
} from '../../platform/services/managed-pi-routing';

let dataBoundaryValue: DataBoundary | null = null;
let balancerPick: SandboxProviderName = 'platinum';
let insertedRow: Record<string, unknown> | undefined;
function resetInsertedRow(): void {
  insertedRow = undefined;
}
let workspaceVolumeStarts: Array<Record<string, unknown>> = [];

const emptyAgents: LoadedAgents = {
  specs: [],
  errors: [],
  defaultAgent: null,
  builtinAgents: { my_kortix: false },
};

mock.module('../../billing/services/billing-gate', () => ({
  ...realBillingGate,
  checkBillingAdmission: async () => ({ ok: true }),
}));
mock.module('../../billing/services/entitlements', () => ({
  ...realEntitlements,
  accountMayUseManagedModels: async () => true,
}));
mock.module('../../shared/audit', () => ({
  ...realAudit,
  recordAuditEvent: async () => {},
}));
mock.module('../../accounts/data-boundary', () => ({
  ...realDataBoundary,
  accountDataBoundary: async () => dataBoundaryValue,
}));
mock.module('../../platform/services/provider-balancer', () => ({
  ...realProviderBalancer,
  selectProvider: async () => balancerPick,
}));
mock.module('../../platform/services/sandbox-region', () => ({
  ...realSandboxRegion,
  resolveSessionPlacement: async () => ({ location: undefined }),
}));
mock.module('../../platform/services/workspace-volume', () => ({
  ...realWorkspaceVolume,
  startWorkspaceVolume: (input: Record<string, unknown>) => {
    workspaceVolumeStarts.push(input);
    if (input.provider && input.provider !== 'platinum') return null;
    return { name: `kws-${String(input.sessionId)}`, location: null };
  },
}));
mock.module('../../platform/services/session-sandbox', () => ({
  ...realSessionSandbox,
  provisionSessionSandbox: async () => {},
}));
mock.module('../../snapshots/builder', () => ({
  ...realTemplates,
  resolveTemplate: async () => ({ slug: 'default' }),
}));
mock.module('../agents', () => ({
  ...realAgents,
  loadProjectAgents: async () => emptyAgents,
  agentGrantAllowsRepository: () => false,
  sandboxFromLoadedAgents: () => null,
  networkFromLoadedAgents: () => null,
  resolveGovernedAgentGrant: () => ({ ok: true }),
  projectRequiresDeclaredAgents: () => false,
  grantFromLoadedAgents: () => null,
  isLaunchableAgentName: () => true,
}));
mock.module('./launcher-repository-access', () => ({
  ...realLauncherRepoAccess,
  launcherMayReadRepository: async () => false,
}));
mock.module('./session-repository-access', () => ({
  ...realSessionRepoAccess,
  repositoryAccessFor: async () => false,
  repositoryAccessDecidedByView: async () => false,
}));
mock.module('./session-connector-bindings', () => ({
  ...realConnectorBindings,
  parseSessionConnectorBindings: () => ({ ok: true, bindings: undefined }),
  validateSessionConnectorBindings: async () => ({ ok: true, bindings: [] }),
  sessionConnectorBindingsRequirePrivateVisibility: () => false,
}));
mock.module('./session-visibility', () => ({
  ...realSessionVisibility,
  loadVisibleSession: async () => null,
  sessionIsTombstoned: () => false,
}));
mock.module('./child-session-limit', () => ({
  ...realChildSessionLimit,
  childSessionLimitRefusal: async () => null,
}));
mock.module('./session-runtime-context', () => ({
  ...realRuntimeContext,
  parseSessionRuntimeContext: () => ({ ok: true, context: undefined }),
  mergeSessionSandboxEnv: (env: unknown) => env,
  reservedRuntimeContextRefusal: () => null,
  buildSessionRuntimeContextEnv: () => ({}),
}));
mock.module('./git', () => ({
  ...realGit,
  withProjectGitAuth: async (project: unknown) => project,
}));
mock.module('../session-log-fork', () => ({
  ...realSessionLogFork,
  copySessionLog: async () => {},
  withForkAttachmentCleanup: async (_p: string, _s: string, fn: () => Promise<unknown>) => fn(),
}));
mock.module('../../llm-gateway/resolution/default-model', () => ({
  ...realDefaultModel,
  isModelServableForAccount: async () => true,
  resolveEffectiveModel: async () => ({ model: null, source: 'platform' as const }),
}));
mock.module('../../llm-gateway/models/served-managed-models', () => ({
  ...realServedManagedModels,
  platformDefaultModelId: () => 'deepseek-v4.1-flash',
  isPlatformDefaultModelId: (id: string) => id === 'deepseek-v4.1-flash',
  servedManagedModels: () => [],
  platformVisionModelId: () => '',
}));
mock.module('../../llm-gateway/models/servable-catalog', () => ({
  ...realServableCatalog,
  servableProjectCatalog: async () => ({
    models: {
      'kortix/deepseek-v4.1-flash': {},
      'anthropic/claude-sonnet-4-6': {},
      'openai/gpt-5.3-codex': {},
    },
  }),
}));

type QueryChain = {
  leftJoin: () => QueryChain;
  innerJoin: () => QueryChain;
  where: () => { limit: () => Promise<unknown[]> };
  limit: () => Promise<unknown[]>;
};

function emptyQueryChain(): QueryChain {
  const chain: QueryChain = {
    leftJoin: () => chain,
    innerJoin: () => chain,
    where: () => Object.assign([], { limit: async () => [] }),
    limit: async () => [],
  };
  return chain;
}

mock.module('../../shared/db', () => ({
  ...realDb,
  db: {
    select: () => ({
      from: () => emptyQueryChain(),
    }),
    update: () => ({
      set: () => ({
        where: async () => [],
      }),
    }),
    insert: () => ({
      values: () => ({
        onConflictDoNothing: async () => [],
        returning: async () => [],
      }),
    }),
    transaction: async (fn: (tx: unknown) => unknown) =>
      fn({
        execute: async () => [],
        select: () => ({
          from: () => ({
            where: async () => [],
          }),
        }),
        insert: (table: unknown) => ({
          values: (value: Record<string, unknown>) => {
            if (table === projectSessions) insertedRow = value;
            return { returning: async () => [value] };
          },
        }),
      }),
  },
}));

const { createProjectSession } = await import('./session-create');

type MutableConfig = {
  KORTIX_URL: string;
  ALLOWED_SANDBOX_PROVIDERS: SandboxProviderName[];
  PLATINUM_API_KEY: string;
  CN_SANDBOX_API_KEY: string;
  KORTIX_MANAGED_PI: string;
  MANAGED_PI_API_URL: string;
  MANAGED_PI_API_KEY: string;
  SESSION_LOG_RESTORE_ENABLED: boolean;
  SESSION_LOG_INGEST_ENABLED: boolean;
};

const mutableConfig = config as unknown as MutableConfig;

function makeProject(metadata: Record<string, unknown> = {}) {
  return {
    projectId: 'synthetic-project',
    accountId: 'synthetic-account',
    defaultBranch: 'main',
    metadata,
    repoUrl: 'https://example.test/repo',
    manifestPath: 'kortix.yaml',
  } as unknown as Parameters<typeof createProjectSession>[0]['project'];
}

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

describe('provider precedence and managed_pi eligibility guards', () => {
  test('disabled cn-e2b project pin refuses instead of silent fallback, unless explicit valid provider takes precedence', () => {
    const platinumOnly = (p: string) => p === 'platinum';

    const removedFromAllowed = resolveSessionProvider({
      requested: null,
      projectPin: 'cn-e2b',
      allowed: ['platinum'],
      isEnabled: platinumOnly,
    });
    expect(removedFromAllowed).toEqual({ unavailablePin: 'cn-e2b' });
    expect(sessionProviderIsLocked(removedFromAllowed)).toBe(false);
    expect(euBoundarySessionProvider(removedFromAllowed, platinumOnly)).toEqual({ refused: true });

    const missingKey = resolveSessionProvider({
      requested: null,
      projectPin: 'cn-e2b',
      allowed: ['platinum', 'cn-e2b'],
      isEnabled: platinumOnly,
    });
    expect(missingKey).toEqual({ unavailablePin: 'cn-e2b' });

    expect(
      resolveSessionProvider({
        requested: 'platinum',
        projectPin: 'cn-e2b',
        allowed: ['platinum'],
        isEnabled: platinumOnly,
      }),
    ).toEqual({ provider: 'platinum' });
  });

  test('project pin managed_pi never locks managed_pi or bypasses eligibility; explicit request managed_pi is 400', () => {
    const withManagedPiEnabled = (p: string) => p === 'platinum' || p === 'managed_pi';

    expect(
      resolveSessionProvider({
        requested: null,
        projectPin: 'managed_pi',
        allowed: ['platinum'],
        isEnabled: withManagedPiEnabled,
      }),
    ).toEqual({ fallback: true });

    expect(
      resolveSessionProvider({
        requested: 'managed_pi',
        projectPin: null,
        allowed: ['platinum'],
        isEnabled: withManagedPiEnabled,
      }),
    ).toEqual({ badRequest: 'managed_pi' });

    expect(
      evaluateManagedPiEligibility(
        eligibleBase({
          projectPin: 'managed_pi',
          managedPiFlagEnabled: false,
          isProviderEnabled: withManagedPiEnabled,
        }),
      ),
    ).toEqual({ eligible: false, reason: 'flag_disabled' });

    expect(
      evaluateManagedPiEligibility(
        eligibleBase({
          projectPin: 'managed_pi',
          harness: 'claude-code',
          isProviderEnabled: withManagedPiEnabled,
        }),
      ),
    ).toEqual({ eligible: false, reason: 'unsupported_harness' });
  });

  test('preserves upstream fallback for unrelated stale pins and disabled non-CN providers', () => {
    const platinumOnly = (p: string) => p === 'platinum';
    const noneEnabled = () => false;

    for (const stale of ['daytona', 'e2b', 'legacy-provider']) {
      expect(
        resolveSessionProvider({
          requested: null,
          projectPin: stale,
          allowed: ['platinum'],
          isEnabled: platinumOnly,
        }),
      ).toEqual({ fallback: true });
    }

    expect(
      resolveSessionProvider({
        requested: null,
        projectPin: 'platinum',
        allowed: ['platinum'],
        isEnabled: noneEnabled,
      }),
    ).toEqual({ fallback: true });

    expect(
      evaluateManagedPiEligibility(
        eligibleBase({
          projectPin: 'cn-e2b',
          allowedProviders: ['platinum'],
          isProviderEnabled: platinumOnly,
        }),
      ),
    ).toEqual({ eligible: false, reason: 'project_pin' });

    expect(
      evaluateManagedPiEligibility(
        eligibleBase({
          projectPin: 'daytona',
          allowedProviders: ['platinum'],
          isProviderEnabled: platinumOnly,
        }),
      ),
    ).toEqual({ eligible: true });
  });
});

describe('session-create routing guards (cn-e2b pin, managed_pi pin, pending_prompt model, provider_secret_pools, EU boundary)', () => {
  beforeEach(() => {
    insertedRow = undefined;
    workspaceVolumeStarts = [];
    dataBoundaryValue = null;
    balancerPick = 'platinum';
    mutableConfig.KORTIX_URL = 'https://api.example.test';
    mutableConfig.ALLOWED_SANDBOX_PROVIDERS = ['platinum', 'cn-e2b'];
    mutableConfig.PLATINUM_API_KEY = 'pt-test-key';
    mutableConfig.CN_SANDBOX_API_KEY = 'cn-test-key';
    mutableConfig.KORTIX_MANAGED_PI = 'on';
    mutableConfig.MANAGED_PI_API_URL = 'https://managed-pi.example.test';
    mutableConfig.MANAGED_PI_API_KEY = 'mp-test-key';
    mutableConfig.SESSION_LOG_RESTORE_ENABLED = true;
    mutableConfig.SESSION_LOG_INGEST_ENABLED = true;
  });

  test('preserves ordinary plain pi managed_pi opt-in positive case (empty body and plain pending_prompt)', async () => {
    const emptyBody = await createProjectSession({
      project: makeProject({ experimental: { managed_pi: true } }),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {},
    });
    expect(emptyBody.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('managed_pi');
    expect(workspaceVolumeStarts).toHaveLength(0);

    resetInsertedRow();
    workspaceVolumeStarts = [];
    const plainPrompt = await createProjectSession({
      project: makeProject({ experimental: { managed_pi: true } }),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: { pending_prompt: { text: 'Summarize this repository' } },
    });
    expect(plainPrompt.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('managed_pi');
    expect(workspaceVolumeStarts).toHaveLength(0);
  });

  test('rejects disabled cn-e2b workspace pin instead of silently rerouting to platinum or managed_pi', async () => {
    mutableConfig.ALLOWED_SANDBOX_PROVIDERS = ['platinum'];
    const removedRes = await createProjectSession({
      project: makeProject({
        default_sandbox_provider: 'cn-e2b',
        experimental: { managed_pi: true },
      }),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {},
    });
    expect(removedRes.error?.status).toBe(503);
    expect(removedRes.error?.body.code).toBe('SANDBOX_PROVIDER_DISABLED');
    expect(insertedRow).toBeUndefined();
    expect(workspaceVolumeStarts).toHaveLength(0);

    mutableConfig.ALLOWED_SANDBOX_PROVIDERS = ['platinum', 'cn-e2b'];
    mutableConfig.CN_SANDBOX_API_KEY = '';
    const keylessRes = await createProjectSession({
      project: makeProject({ default_sandbox_provider: 'cn-e2b' }),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {},
    });
    expect(keylessRes.error?.status).toBe(503);
    expect(keylessRes.error?.body.code).toBe('SANDBOX_PROVIDER_DISABLED');
    expect(insertedRow).toBeUndefined();

    // Explicit valid user provider still takes precedence over a disabled cn-e2b pin.
    mutableConfig.ALLOWED_SANDBOX_PROVIDERS = ['platinum'];
    const explicitOverride = await createProjectSession({
      project: makeProject({
        default_sandbox_provider: 'cn-e2b',
        experimental: { managed_pi: true },
      }),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: { provider: 'platinum' },
    });
    expect(explicitOverride.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('platinum');
  });

  test('project pin managed_pi never bypasses feature flag or harness eligibility', async () => {
    const flagOff = await createProjectSession({
      project: makeProject({ default_sandbox_provider: 'managed_pi' }),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {},
    });
    expect(flagOff.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('platinum');

    resetInsertedRow();
    const unsupportedHarness = await createProjectSession({
      project: makeProject({
        default_sandbox_provider: 'managed_pi',
        experimental: { managed_pi: true },
      }),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: { harness: 'claude-code' },
    });
    expect(unsupportedHarness.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('platinum');

    resetInsertedRow();
    const explicitManagedPi = await createProjectSession({
      project: makeProject({ experimental: { managed_pi: true } }),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: { provider: 'managed_pi' },
    });
    expect(explicitManagedPi.error?.status).toBe(400);
    expect(insertedRow).toBeUndefined();
  });

  test('pending_prompt.model and explicit provider_secret_pools keep the session on full kortixd', async () => {
    const webPromptModel = await createProjectSession({
      project: makeProject({ experimental: { managed_pi: true } }),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {
        pending_prompt: {
          text: 'Use my selected model',
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' },
        },
      },
    });
    expect(webPromptModel.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('platinum');

    resetInsertedRow();
    const secretPools = await createProjectSession({
      project: makeProject({ experimental: { managed_pi: true } }),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {
        provider_secret_pools: { openai: ['secret-pool-1'] },
      },
    });
    expect(secretPools.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('platinum');
  });

  test('EU data boundary ("eu") blocks managed_pi and routes to platinum', async () => {
    dataBoundaryValue = 'eu';
    const res = await createProjectSession({
      project: makeProject({ experimental: { managed_pi: true } }),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {},
    });
    expect(res.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('platinum');
  });

  test('unrelated stale pin (daytona) preserves upstream fallback behavior', async () => {
    const flagOff = await createProjectSession({
      project: makeProject({ default_sandbox_provider: 'daytona' }),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {},
    });
    expect(flagOff.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('platinum');

    resetInsertedRow();
    const flagOn = await createProjectSession({
      project: makeProject({
        default_sandbox_provider: 'daytona',
        experimental: { managed_pi: true },
      }),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {},
    });
    expect(flagOn.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('managed_pi');
  });
});
