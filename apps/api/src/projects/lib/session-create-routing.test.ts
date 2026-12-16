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
import { HARNESS_IDS, type HarnessId } from '@kortix/api-contract';
import type { EnvironmentNetwork } from '@kortix/shared/sandbox';
import type { LoadedAgents } from '../agents/types';
import { config, type SandboxProviderName } from '../../config';

const PARENT_IDS: Record<HarnessId, string> = {
  pi: '10000000-0000-4000-8000-000000000001',
  'pi-minimal': '10000000-0000-4000-8000-000000000002',
  'claude-code': '10000000-0000-4000-8000-000000000003',
  codex: '10000000-0000-4000-8000-000000000004',
  'deepseek-harness': '10000000-0000-4000-8000-000000000005',
  hermes: '10000000-0000-4000-8000-000000000006',
};
const FORK_SOURCE_VOLUME_ID = '20000000-0000-4000-8000-000000000001';

const parentRows = new Map<string, Record<string, unknown>>([
  ...HARNESS_IDS.map((harness): [string, Record<string, unknown>] => [
    PARENT_IDS[harness],
    {
      sessionId: PARENT_IDS[harness],
      projectId: 'synthetic-project',
      accountId: 'synthetic-account',
      visibility: 'private',
      origin: 'user',
      initiatorType: 'member',
      initiatorId: 'synthetic-user',
      spaceId: null,
      agentName: 'default',
      harness,
      harnessOptions: {},
      metadata: {},
    },
  ]),
  [
    FORK_SOURCE_VOLUME_ID,
    {
      sessionId: FORK_SOURCE_VOLUME_ID,
      projectId: 'synthetic-project',
      accountId: 'synthetic-account',
      visibility: 'private',
      origin: 'user',
      initiatorType: 'member',
      initiatorId: 'synthetic-user',
      spaceId: null,
      agentName: 'default',
      harness: 'pi',
      harnessOptions: {},
      metadata: {
        workspace_volume: { name: `kws-${FORK_SOURCE_VOLUME_ID}`, location: null },
      },
    },
  ],
]);

let loadedAgentsState: LoadedAgents = {
  specs: [],
  errors: [],
  defaultAgent: null,
  builtinAgents: { my_kortix: false },
};
let agentNetwork: EnvironmentNetwork | null = null;
let euBoundaryEnabled = false;
let balancerPick: SandboxProviderName = 'platinum';
let selectedSessionId: string | null = null;
let insertedRow: Record<string, unknown> | undefined;
function resetInsertedRow(): void {
  insertedRow = undefined;
}
let provisionedCalls: Array<Record<string, unknown>> = [];
let workspaceVolumeStarts: Array<Record<string, unknown>> = [];
let parsedRuntimeCtx: Record<string, unknown> | undefined;
let parsedConnectors: Record<string, string> | undefined;
let validatedConnectors: Array<{ alias: string; connectorId: string; connectionId: string }> = [];
let placementLocation: string | undefined;

mock.module('../../billing/services/billing-gate', () => ({ ...realBillingGate, checkBillingAdmission: async () => ({ ok: true }) }));
mock.module('../../billing/services/entitlements', () => ({ ...realEntitlements, accountMayUseManagedModels: async () => true }));
mock.module('../../shared/audit', () => ({ ...realAudit, recordAuditEvent: async () => {} }));
mock.module('../../accounts/data-boundary', () => ({
  ...realDataBoundary,
  accountDataBoundary: async () => euBoundaryEnabled,
}));
mock.module('../../platform/services/provider-balancer', () => ({
  ...realProviderBalancer,
  selectProvider: async () => balancerPick,
}));
mock.module('../../platform/services/sandbox-region', () => ({
  ...realSandboxRegion,
  resolveSessionPlacement: async () => ({ location: placementLocation }),
}));
mock.module('../../platform/services/workspace-volume', () => ({
  ...realWorkspaceVolume,
  startWorkspaceVolume: (input: Record<string, unknown>) => {
    workspaceVolumeStarts.push(input);
    if (input.provider && input.provider !== 'platinum') return null;
    return { name: `kws-${String(input.sessionId)}`, location: (input.location as string | undefined) ?? null };
  },
  forkWorkspaceVolume: async (sessionId: string) => ({ name: `kws-${sessionId}`, location: null }),
}));
mock.module('../../platform/services/session-sandbox', () => ({
  ...realSessionSandbox,
  provisionSessionSandbox: async (opts: Record<string, unknown>) => {
    provisionedCalls.push(opts);
  },
}));
mock.module('../../snapshots/builder', () => ({
  ...realTemplates,
  resolveTemplate: async () => ({ slug: 'custom-box' }),
}));
mock.module('../agents', () => ({
  ...realAgents,
  loadProjectAgents: async () => loadedAgentsState,
  agentGrantAllowsRepository: () => false,
  sandboxFromLoadedAgents: () => null,
  networkFromLoadedAgents: () => agentNetwork,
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
  parseSessionConnectorBindings: () => ({ ok: true, bindings: parsedConnectors }),
  validateSessionConnectorBindings: async () => ({ ok: true, bindings: validatedConnectors }),
  sessionConnectorBindingsRequirePrivateVisibility: () => false,
}));
mock.module('./session-visibility', () => ({
  ...realSessionVisibility,
  loadVisibleSession: async (_loaded: unknown, sessionId: string) => {
    const row = parentRows.get(sessionId);
    return row ? { row, grants: [], canManageProject: true, ownerIsMachine: false } : null;
  },
  sessionIsTombstoned: () => false,
}));
mock.module('./child-session-limit', () => ({
  ...realChildSessionLimit,
  childSessionLimitRefusal: async () => null,
}));
mock.module('./session-runtime-context', () => ({
  ...realRuntimeContext,
  parseSessionRuntimeContext: () => ({ ok: true, context: parsedRuntimeCtx }),
  mergeSessionSandboxEnv: (env: unknown) => env,
  reservedRuntimeContextRefusal: () => null,
  buildSessionRuntimeContextEnv: () => ({}),
}));
mock.module('./git', () => ({ ...realGit, withProjectGitAuth: async (project: unknown) => project }));
mock.module('../session-log-fork', () => ({
  ...realSessionLogFork,
  copySessionLog: async () => {},
  withForkAttachmentCleanup: async (_projectId: string, _sessionId: string, fn: () => Promise<unknown>) => fn(),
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
mock.module('../../shared/db', () => ({
  ...realDb,
  db: {
    select: (fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        let hasJoin = false;
        const rowsForTable = () => {
          if (table !== projectSessions || hasJoin || (fields && 'space' in fields)) return [];
          const row = selectedSessionId ? parentRows.get(selectedSessionId) : undefined;
          return row ? [row] : [];
        };
        const resultChain = () => Object.assign(rowsForTable(), { limit: async () => rowsForTable() });
        const joinChain = (): any => ({
          leftJoin: () => {
            hasJoin = true;
            return joinChain();
          },
          innerJoin: () => {
            hasJoin = true;
            return joinChain();
          },
          where: () => resultChain(),
          limit: async () => rowsForTable(),
        });
        return joinChain();
      },
    }),
    update: () => ({
      set: () => ({
        where: async () => [],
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

function managedPiProject(extra: Record<string, unknown> = {}) {
  return makeProject({
    experimental: { managed_pi: true },
    ...extra,
  });
}

describe('session-create harness + provider routing (all 6 harnesses, inheritance, cn-e2b, managed_pi)', () => {
  beforeEach(() => {
    insertedRow = undefined;
    provisionedCalls = [];
    workspaceVolumeStarts = [];
    selectedSessionId = null;
    agentNetwork = null;
    euBoundaryEnabled = false;
    balancerPick = 'platinum';
    parsedRuntimeCtx = undefined;
    parsedConnectors = undefined;
    validatedConnectors = [];
    placementLocation = undefined;
    loadedAgentsState = {
      specs: [],
      errors: [],
      defaultAgent: null,
      builtinAgents: { my_kortix: false },
    };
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

  test('managed_pi is default OFF: plain pi without project flag routes to default box provider, not managed_pi', async () => {
    const result = await createProjectSession({
      project: makeProject({}),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {},
    });
    expect(result.error).toBeUndefined();
    expect(insertedRow?.harness).toBe('pi');
    expect(insertedRow?.sandboxProvider).toBe('platinum');
    expect(workspaceVolumeStarts).toHaveLength(1);
    expect(workspaceVolumeStarts[0]?.provider).toBe('platinum');
  });

  test('plain pi with managed_pi opt-in flag routes to managed_pi and starts NO Platinum workspace volume', async () => {
    const result = await createProjectSession({
      project: managedPiProject(),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {},
    });
    expect(result.error).toBeUndefined();
    expect(insertedRow?.harness).toBe('pi');
    expect(insertedRow?.sandboxProvider).toBe('managed_pi');
    expect(workspaceVolumeStarts).toHaveLength(0);
  });

  test('all 5 non-plain-pi harnesses stay on full kortixd even when managed_pi flag is ON', async () => {
    const nonPlainPiHarnesses: HarnessId[] = [
      'pi-minimal',
      'claude-code',
      'codex',
      'deepseek-harness',
      'hermes',
    ];
    for (const harness of nonPlainPiHarnesses) {
      resetInsertedRow();
      workspaceVolumeStarts = [];
      const result = await createProjectSession({
        project: managedPiProject(),
        userId: 'synthetic-user',
        requestingPrincipalType: 'human',
        body: { harness },
      });
      expect(result.error).toBeUndefined();
      expect(insertedRow?.harness).toBe(harness);
      expect(insertedRow?.sandboxProvider).toBe('platinum');
    }
  });

  test('plain pi with custom harness_options stays on full kortixd even when managed_pi flag is ON', async () => {
    const result = await createProjectSession({
      project: managedPiProject(),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: { harness: 'pi', harness_options: { codemode: 'on' } },
    });
    expect(result.error).toBeUndefined();
    expect(insertedRow?.harness).toBe('pi');
    expect(insertedRow?.sandboxProvider).toBe('platinum');
  });

  test('child sessions evaluate managed_pi AFTER inheriting harness from parent across all 6 harnesses', async () => {
    for (const harness of HARNESS_IDS) {
      resetInsertedRow();
      workspaceVolumeStarts = [];
      selectedSessionId = PARENT_IDS[harness];
      const result = await createProjectSession({
        project: managedPiProject(),
        userId: 'synthetic-user',
        requestingPrincipalType: 'human',
        callerSessionId: PARENT_IDS[harness],
        body: {},
      });
      expect(result.error).toBeUndefined();
      expect(insertedRow?.harness).toBe(harness);
      if (harness === 'pi') {
        expect(insertedRow?.sandboxProvider).toBe('managed_pi');
        expect(workspaceVolumeStarts).toHaveLength(0);
      } else {
        expect(insertedRow?.sandboxProvider).toBe('platinum');
        expect(workspaceVolumeStarts).toHaveLength(1);
      }
    }
  });

  test('domestic cn-e2b project pin overrides managed_pi flag and starts NO Platinum workspace volume', async () => {
    const result = await createProjectSession({
      project: managedPiProject({ default_sandbox_provider: 'cn-e2b' }),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {},
    });
    expect(result.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('cn-e2b');
    expect(workspaceVolumeStarts).toHaveLength(0);
  });

  test('domestic-only deployment (ALLOWED_SANDBOX_PROVIDERS=[cn-e2b]) never silently reroutes to managed_pi', async () => {
    mutableConfig.ALLOWED_SANDBOX_PROVIDERS = ['cn-e2b'];
    balancerPick = 'cn-e2b';
    const result = await createProjectSession({
      project: managedPiProject(),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {},
    });
    expect(result.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('cn-e2b');
    expect(workspaceVolumeStarts).toHaveLength(0);
  });

  test('explicit provider request, unknown provider failure, and EU data boundary refusal routes', async () => {
    // Explicit provider wins over managed_pi flag
    const explicit = await createProjectSession({
      project: managedPiProject(),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: { provider: 'platinum' },
    });
    expect(explicit.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('platinum');

    // Unknown provider returns 400
    resetInsertedRow();
    const unknown = await createProjectSession({
      project: managedPiProject(),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: { provider: 'removed-provider' },
    });
    expect(unknown.error?.status).toBe(400);
    expect(insertedRow).toBeUndefined();

    // EU data boundary forces Platinum (never managed_pi) and refuses cn-e2b
    euBoundaryEnabled = true;
    const euDefault = await createProjectSession({
      project: managedPiProject(),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {},
    });
    expect(euDefault.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('platinum');

    resetInsertedRow();
    const euCnRefused = await createProjectSession({
      project: managedPiProject(),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: { provider: 'cn-e2b' },
    });
    expect(euCnRefused.error?.status).toBe(403);
    expect(insertedRow).toBeUndefined();
  });

  test('network policy, custom agent, explicit model, goals, evals, workspace cache build, and bots fail closed to full kortixd', async () => {
    // Network policy
    agentNetwork = { allow: ['api.example.test'] };
    let res = await createProjectSession({
      project: managedPiProject(),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {},
    });
    expect(res.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('platinum');
    agentNetwork = null;

    // Named custom agent
    resetInsertedRow();
    res = await createProjectSession({
      project: managedPiProject(),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: { agent_name: 'coder' },
    });
    expect(res.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('platinum');

    // Explicit model override (pi-compatible model)
    resetInsertedRow();
    res = await createProjectSession({
      project: managedPiProject(),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: { model: 'openai/gpt-5.3-codex' },
    });
    expect(res.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('platinum');

    // Goal session
    resetInsertedRow();
    res = await createProjectSession({
      project: managedPiProject(),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {},
      metadata: { goal_id: 'goal-1', unattended: true },
    });
    expect(res.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('platinum');

    // Eval session
    resetInsertedRow();
    res = await createProjectSession({
      project: managedPiProject(),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {},
      metadata: { eval_job_id: 'eval-1' },
    });
    expect(res.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('platinum');

    // Workspace cache build session
    resetInsertedRow();
    res = await createProjectSession({
      project: managedPiProject(),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {},
      metadata: { workspace_cache_build: { state: 'starting', started_at: new Date().toISOString() } },
    });
    expect(res.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('platinum');

    // Runtime context
    resetInsertedRow();
    parsedRuntimeCtx = { custom_key: 'value' };
    res = await createProjectSession({
      project: managedPiProject(),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {},
    });
    expect(res.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('platinum');
    parsedRuntimeCtx = undefined;

    // Non-default region
    resetInsertedRow();
    placementLocation = 'us-east';
    res = await createProjectSession({
      project: managedPiProject(),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {},
    });
    expect(res.error).toBeUndefined();
    expect(insertedRow?.sandboxProvider).toBe('platinum');
  });

  test('forking a Platinum-volume session onto cn-e2b fails with 409 workspace_provider_mismatch', async () => {
    selectedSessionId = FORK_SOURCE_VOLUME_ID;
    const res = await createProjectSession({
      project: makeProject({ default_sandbox_provider: 'cn-e2b' }),
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: { fork_from_session_id: FORK_SOURCE_VOLUME_ID },
    });
    expect(res.error).toMatchObject({
      status: 409,
      body: { code: 'workspace_provider_mismatch' },
    });
    expect(insertedRow).toBeUndefined();
  });
});
