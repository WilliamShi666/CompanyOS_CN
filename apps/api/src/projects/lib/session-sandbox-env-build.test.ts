import { beforeEach, describe, expect, mock, test } from 'bun:test';

let dbHarness: string | null = 'pi';
let piBundleCalls = 0;
let selectedCompileCalls = 0;
let fullCompileCalls = 0;
let workspaceObserveCalls = 0;
let mockManifestRaw: Record<string, unknown> = {};
let warnMessages: Array<{ msg: string; meta?: unknown }> = [];

const realLogger = await import('../../lib/logger');
mock.module('../../lib/logger', () => ({
  ...realLogger,
  logger: {
    ...realLogger.logger,
    warn: (msg: string, meta?: unknown) => {
      warnMessages.push({ msg, meta });
    },
  },
}));

const realDb = await import('../../shared/db');
mock.module('../../shared/db', () => ({
  ...realDb,
  db: {
    select: () => ({
      from: () => ({
        leftJoin: () => ({
          leftJoin: () => ({
            where: () => ({
              limit: async () => [],
            }),
          }),
        }),
        where: () => ({
          limit: async () => [
            {
              secretsAllowlist: null,
              createdBy: 'user-1',
              metadata: {},
              harness: dbHarness,
              harnessOptions: {},
            },
          ],
        }),
      }),
    }),
  },
}));

const realPiBundle = await import('../../pi-packages/bundle');
mock.module('../../pi-packages/bundle', () => ({
  ...realPiBundle,
  piPackageBundleForSession: async () => {
    piBundleCalls++;
    return {
      digest: 'a'.repeat(64),
      url: 'https://bucket.example/bundle.tar.gz',
      fallbackUrl: 'https://bucket.example/fallback.tar.gz',
    };
  },
}));

const realCompile = await import('./compile-agent-config');
mock.module('./compile-agent-config', () => ({
  ...realCompile,
  agentConfigEtag: () => null,
  manifestPiCodemode: () => null,
  manifestPiContext: () => null,
  manifestPiPackages: () => ['npm:pi-web-access@0.30.0'],
  manifestWorkspaceSetup: realCompile.manifestWorkspaceSetup,
  observeWorkspaceManifest: async (
    _p: unknown,
    _r: unknown,
    opts?: { onManifest?: (raw: Record<string, unknown>) => void },
  ) => {
    workspaceObserveCalls++;
    const { agents: _agents, default_agent: _defaultAgent, ...workspace } = mockManifestRaw;
    opts?.onManifest?.(workspace);
  },
  resolveCompiledAgentConfigForSession: async (
    _p: unknown,
    _r: unknown,
    opts?: { onManifest?: (raw: Record<string, unknown>) => void },
  ) => {
    fullCompileCalls++;
    opts?.onManifest?.(mockManifestRaw);
    return null;
  },
  resolveSelectedAgentConfigForSession: async (
    _p: unknown,
    agentName: string,
    _r: unknown,
    opts?: { onManifest?: (raw: Record<string, unknown>) => void },
  ) => {
    selectedCompileCalls++;
    opts?.onManifest?.(mockManifestRaw);
    if (agentName === 'mykortix') {
      throw new realCompile.CompileAgentConfigError('Agent "mykortix" is not declared.', agentName);
    }
    return null;
  },
}));

const realSecretGrant = await import('./secret-grant');
mock.module('./secret-grant', () => ({
  ...realSecretGrant,
  resolveSessionSecretGrant: async () => 'all',
}));

const realSecrets = await import('../secrets');
mock.module('../secrets', () => ({
  ...realSecrets,
  listProjectSecretsSnapshotForUser: async () => ({
    env: {},
    names: [],
    revision: 'rev-1',
    capabilitiesJson: '[]',
  }),
}));

mock.module('../../config-releases/publish', () => ({
  configReleaseEnvForSession: async () => null,
}));

const realRuntimeCtx = await import('./session-runtime-context');
mock.module('./session-runtime-context', () => ({
  ...realRuntimeCtx,
  buildSessionRuntimeContextEnv: async () => ({}),
}));

mock.module('./feature-flag-env', () => ({
  buildFeatureFlagSandboxEnv: async () => ({}),
}));

const realPersonal = await import('./personal-resources');
mock.module('./personal-resources', () => ({
  ...realPersonal,
  resolveSessionPersonalOwner: async () => 'user-1',
}));

const realEntitlements = await import('../../billing/services/entitlements');
mock.module('../../billing/services/entitlements', () => ({
  ...realEntitlements,
  accountMayUseManagedModels: async () => true,
}));

const realRepoint = await import('../../llm-gateway/resolution/session-model-repoint');
mock.module('../../llm-gateway/resolution/session-model-repoint', () => ({
  ...realRepoint,
  repointRetiredSessionModel: async (m: string) => m,
}));

const { buildSessionSandboxEnvVars } = await import('./session-sandbox-env-build');

const BASE_ARGS = {
  accountId: 'acc-1',
  projectId: 'proj-1',
  sessionId: 'sess-1',
  userId: 'user-1',
  repoUrl: 'https://example.test/repo.git',
  baseRef: 'main',
  defaultBranch: 'main',
  agentName: 'default',
};

describe('buildSessionSandboxEnvVars — Finding #10 policyRead before piPackagesRead', () => {
  beforeEach(() => {
    piBundleCalls = 0;
    selectedCompileCalls = 0;
    fullCompileCalls = 0;
    workspaceObserveCalls = 0;
    mockManifestRaw = {};
    warnMessages = [];
  });

  test('skips pi package S3 bundle read when input.harness is omitted and DB harness !== pi', async () => {
    dbHarness = 'claude-code';
    const env = await buildSessionSandboxEnvVars(BASE_ARGS);
    expect(piBundleCalls).toBe(0);
    expect(env.KORTIX_HARNESS).toBe('claude-code');
    expect(env).not.toHaveProperty('KORTIX_PI_PACKAGES_BUNDLE_URL');
  });

  test('reads pi package S3 bundle when DB harness is pi and input.harness is omitted', async () => {
    dbHarness = 'pi';
    const env = await buildSessionSandboxEnvVars(BASE_ARGS);
    expect(piBundleCalls).toBe(1);
    expect(env.KORTIX_HARNESS).toBe('pi');
    expect(env.KORTIX_PI_PACKAGES_BUNDLE_URL).toBe('https://bucket.example/bundle.tar.gz');
  });

  test('My Kortix observes workspace environment from kortix.yaml without compiling agents or throwing undeclared', async () => {
    dbHarness = 'claude-code';
    mockManifestRaw = {
      default_agent: 'worker',
      agents: { worker: { model: 'kortix/test' } },
      default_environment: 'dev',
      environments: {
        dev: {
          repos: [{ path: '/workspace/app' }],
          setup: ['echo ready'],
        },
      },
      env: { required: ['SYNTHETIC_REQUIRED_SECRET'] },
    };
    const env = await buildSessionSandboxEnvVars({
      ...BASE_ARGS,
      agentName: 'mykortix',
      platformMetaAgent: true,
    });
    expect(selectedCompileCalls).toBe(0);
    expect(fullCompileCalls).toBe(0);
    expect(workspaceObserveCalls).toBe(1);
    expect(
      warnMessages.filter((w) => w.msg.includes('My Kortix could not read the workspace environment')),
    ).toEqual([]);
    expect(env.KORTIX_META_AGENT).toBe('1');
    expect(env.KORTIX_HARNESS).toBe('claude-code');
    expect(env.KORTIX_COMPILED_AGENT_CONFIG).toBeTruthy();
    expect(env.KORTIX_REQUIRED_SECRETS).toBe('SYNTHETIC_REQUIRED_SECRET');
    expect(env.KORTIX_WORKSPACE_SETUP).toBeTruthy();
    const decodedSetup = JSON.parse(Buffer.from(env.KORTIX_WORKSPACE_SETUP!, 'base64').toString('utf8'));
    expect(decodedSetup).toEqual({
      version: 1,
      repos: [{ path: '/workspace/app' }],
      setup: [{ run: 'echo ready' }],
    });
  });
});
