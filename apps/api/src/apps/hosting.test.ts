import { describe, expect, test } from 'bun:test';
import type { SandboxProvider } from '../platform/providers';
import type { SandboxProviderAdapter } from '../snapshots/providers';
import {
  APP_CONTROL_PORT,
  APP_INGRESS_PORT,
  AppHostingProvider,
  appControlToken,
  appControlTokenHash,
} from './hosting';

const secret = 'test-secret-at-least-sixteen-characters';

function dependencies() {
  const builds: any[] = [];
  const creates: any[] = [];
  const appRuntimeStarts: string[] = [];
  const appRuntimeStartOptions: Array<{ envVars?: Record<string, string> } | undefined> = [];
  const ingressCalls: any[] = [];
  const fetchCalls: any[] = [];
  const snapshot = {
    buildSnapshot: async (...args: any[]) => { builds.push(args); },
  } as unknown as SandboxProviderAdapter;
  const runtime = {
    create: async (input: any) => {
      creates.push(input);
      return { externalId: 'box-1', baseUrl: 'https://api.test/v1/p/box-1/8080', metadata: {} };
    },
    resolveIngress: async (externalId: string, request: any) => {
      ingressCalls.push({ externalId, request });
      return {
        url: `https://${request.port}-box.test`,
        headers: { 'x-provider-auth': 'provider-token' },
        effectivePort: request.port,
      };
    },
    start: async () => {},
    ensureRunning: async () => {},
    getStatus: async () => 'running',
    ensureAppRuntimeStarted: async (
      externalId: string,
      opts?: { envVars?: Record<string, string> },
    ) => {
      appRuntimeStarts.push(externalId);
      appRuntimeStartOptions.push(opts);
    },
    stop: async () => {},
    remove: async () => {},
  } as unknown as SandboxProvider;
  const responses = [
    { status: 'starting', ready: false },
    { status: 'running', ready: true },
  ];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    fetchCalls.push({ url: String(url), init });
    return Response.json(responses.shift() ?? { status: 'running', ready: true });
  };
  const hosting = new AppHostingProvider({
    snapshotProvider: () => snapshot,
    runtimeProvider: () => runtime,
    controlSecret: secret,
    fetch: fetch as typeof globalThis.fetch,
    sleep: async () => {},
  });
  return { hosting, builds, creates, appRuntimeStarts, appRuntimeStartOptions, ingressCalls, fetchCalls };
}

describe('AppHostingProvider', () => {
  test('derives a stable non-reversible control token hash', () => {
    const first = appControlToken('runtime-1', secret);
    expect(first).toBe(appControlToken('runtime-1', secret));
    expect(first).not.toBe(appControlToken('runtime-2', secret));
    expect(appControlTokenHash(first)).toHaveLength(64);
    expect(appControlTokenHash(first)).not.toContain(first);
  });

  test('builds the provider snapshot with the App runtime profile', async () => {
    const { hosting, builds } = dependencies();
    await hosting.buildImage({
      provider: 'platinum',
      snapshotName: 'kortix-app-deployment-1',
      slug: 'hello',
      sourceDir: '/tmp/source',
      dockerfile: 'FROM nginx:alpine',
      runtimeSpec: { static_root: '/usr/share/nginx/html' },
      machine: { cpuCores: 1, memoryGb: 2, diskGb: 10 },
    });

    expect(builds[0]![0]).toMatchObject({
      snapshotName: 'kortix-app-deployment-1',
      userDockerfile: 'FROM nginx:alpine',
      runtimeProfile: 'app',
      appContext: {
        sourceDir: '/tmp/source',
        runtimeSpec: { static_root: '/usr/share/nginx/html' },
      },
      // The template keeps Platinum's minimal defaults (see the next test).
      spec: { cpu: 1, memoryGb: 1, diskGb: 1 },
    });
  });

  test('a Platinum App template has minimal defaults; the machine size goes to create', async () => {
    const { hosting, builds, creates } = dependencies();
    await hosting.buildImage({
      provider: 'platinum', snapshotName: 'kortix-appimg-1', slug: 'hello', dockerfile: 'FROM nginx:alpine',
      runtimeSpec: {}, machine: { cpuCores: 4, memoryGb: 8, diskGb: 40 },
    });
    expect(builds[0]![0].spec).toEqual({ cpu: 1, memoryGb: 1, diskGb: 1 });
    await hosting.createRuntime({
      provider: 'platinum', runtimeId: 'runtime-1', accountId: 'account-1', userId: 'user-1', name: 'app-hello-v1',
      snapshotName: 'kortix-appimg-1', machine: { cpuCores: 4, memoryGb: 8, diskGb: 40 },
      volumes: { '/data': { volume: 'kapp-dev-1' } },
    });
    expect(creates[0]).toMatchObject({
      resourceSpec: { cpuCores: 4, memoryGb: 8, diskGb: 40 },
      volumes: { '/data': { volume: 'kapp-dev-1' } },
      volumesRequired: true,
    });
  });

  test('creates an App workload with only the derived appd token', async () => {
    const { hosting, creates, appRuntimeStarts, appRuntimeStartOptions } = dependencies();
    const result = await hosting.createRuntime({
      provider: 'platinum',
      runtimeId: 'runtime-1',
      accountId: 'account-1',
      userId: 'user-1',
      name: 'app-hello-v1',
      snapshotName: 'kortix-app-deployment-1',
      machine: { cpuCores: 1, memoryGb: 2, diskGb: 10 },
      // An obsolete caller must not be able to shrink the provider safety
      // backstop below the control-plane idle deadline.
      autoStopMinutes: 5,
    } as any);

    expect(creates[0]).toMatchObject({
      workloadType: 'app',
      snapshot: 'kortix-app-deployment-1',
      publishedPorts: [APP_CONTROL_PORT, APP_INGRESS_PORT],
      envVars: { KORTIX_APPD_TOKEN: appControlToken('runtime-1', secret) },
    });
    expect(creates[0].autoStopInterval).toBeUndefined();
    expect(creates[0].envVars.KORTIX_TOKEN).toBeUndefined();
    expect(result.controlTokenHash).toBe(
      appControlTokenHash(appControlToken('runtime-1', secret)),
    );
    expect(appRuntimeStarts).toEqual(['box-1']);
    expect(appRuntimeStartOptions[0]?.envVars).toEqual({
      KORTIX_APPD_TOKEN: appControlToken('runtime-1', secret),
    });
  });

  test('an always-on App is persistent; an on-demand App keeps the provider backstop', async () => {
    const input = {
      runtimeId: 'runtime-1', accountId: 'account-1', userId: 'user-1', name: 'app-hello-v1',
      snapshotName: 'kortix-app-deployment-1', machine: { cpuCores: 1, memoryGb: 2, diskGb: 10 }, alwaysOn: true,
    };
    const { hosting, creates } = dependencies();
    await hosting.createRuntime({ ...input, provider: 'platinum' });
    await hosting.createRuntime({ ...input, provider: 'platinum', alwaysOn: false });
    // On Platinum 0 means persistent.
    expect(creates.map((create) => create.autoStopInterval)).toEqual([0, undefined]);
  });

  test('restarts the App runtime daemon after provider start and cold wake', async () => {
    const { hosting, appRuntimeStarts } = dependencies();

    await hosting.start('platinum', 'box-1');
    await hosting.ensureRunning('platinum', 'box-1');

    expect(appRuntimeStarts).toEqual(['box-1', 'box-1']);
  });

  test('treats a provider start conflict as success when the runtime is already running', async () => {
    const events: string[] = [];
    const runtime = {
      start: async () => {
        events.push('start');
        throw new Error('Sandbox is already started');
      },
      getStatus: async () => {
        events.push('status');
        return 'running' as const;
      },
      ensureAppRuntimeStarted: async () => { events.push('appd'); },
    } as unknown as SandboxProvider;
    const hosting = new AppHostingProvider({ runtimeProvider: () => runtime });

    await hosting.start('platinum', 'box-1');

    expect(events).toEqual(['start', 'status', 'status', 'appd']);
  });

  test('waits for provider running state before starting appd after a cold wake', async () => {
    const events: string[] = [];
    const statuses = ['stopped', 'unknown', 'running'] as const;
    let statusIndex = 0;
    const runtime = {
      ensureRunning: async () => { events.push('wake'); },
      getStatus: async () => {
        const providerStatus = statuses[Math.min(statusIndex, statuses.length - 1)]!;
        statusIndex += 1;
        events.push(`status:${providerStatus}`);
        return providerStatus;
      },
      ensureAppRuntimeStarted: async () => { events.push('appd'); },
    } as unknown as SandboxProvider;
    const hosting = new AppHostingProvider({
      runtimeProvider: () => runtime,
      sleep: async () => {},
    });

    await hosting.ensureRunning('platinum', 'box-1');

    expect(events).toEqual(['wake', 'status:stopped', 'status:unknown', 'status:running', 'appd']);
  });

  test('a box whose start failed is recovered in place once, then wakes', async () => {
    const events: string[] = [];
    const statuses = ['removed', 'removed', 'unknown', 'running'] as const;
    let statusIndex = 0;
    const runtime = {
      ensureRunning: async () => { events.push('wake'); },
      getStatus: async () => statuses[Math.min(statusIndex++, statuses.length - 1)]!,
      recoverInPlace: async () => { events.push('recover'); return 'recovering'; },
      ensureAppRuntimeStarted: async () => { events.push('appd'); },
    } as unknown as SandboxProvider;
    const hosting = new AppHostingProvider({ runtimeProvider: () => runtime, sleep: async () => {} });

    await hosting.ensureRunning('platinum', 'box-1');

    expect(events).toEqual(['wake', 'recover', 'appd']);
  });

  test('a box that cannot be recovered in place fails the wake', async () => {
    const runtime = {
      ensureRunning: async () => {},
      getStatus: async () => 'removed',
      recoverInPlace: async () => 'unavailable',
      ensureAppRuntimeStarted: async () => {},
    } as unknown as SandboxProvider;
    const hosting = new AppHostingProvider({ runtimeProvider: () => runtime, sleep: async () => {} });

    await expect(hosting.ensureRunning('platinum', 'box-1')).rejects.toThrow('entered removed while waking');
  });

  test('treats an already stopped provider runtime as an idempotent stop', async () => {
    const events: string[] = [];
    const runtime = {
      stop: async () => {
        events.push('stop');
        throw new Error('Sandbox is not in a stoppable state');
      },
      getStatus: async () => {
        events.push('status');
        return 'stopped' as const;
      },
    } as unknown as SandboxProvider;
    const hosting = new AppHostingProvider({ runtimeProvider: () => runtime });

    await hosting.stop('platinum', 'box-1');

    expect(events).toEqual(['stop', 'status']);
  });

  test('resolves a stop that conflicts with a provider state change once the sandbox settles stopped', async () => {
    // A provider can refuse a stop with "Sandbox state change in progress"
    // while a concurrent lifecycle transition moves the sandbox. The reported state
    // still reads running at that instant, so stop must wait for the
    // transition to settle instead of failing the request.
    const events: string[] = [];
    const statuses = ['running', 'stopped'];
    const runtime = {
      stop: async () => {
        events.push('stop');
        throw new Error('Sandbox state change in progress');
      },
      getStatus: async () => {
        events.push('status');
        return (statuses.shift() ?? 'stopped') as 'running' | 'stopped';
      },
    } as unknown as SandboxProvider;
    const hosting = new AppHostingProvider({ runtimeProvider: () => runtime, sleep: async () => {} });

    await hosting.stop('platinum', 'box-1');

    expect(events).toEqual(['stop', 'status', 'stop', 'status']);
  });

  test('retries a stop whose sandbox settles back to running after a state-change conflict', async () => {
    const events: string[] = [];
    const statuses = ['running', 'running'];
    const runtime = {
      stop: async () => {
        events.push('stop');
        if (events.filter((event) => event === 'stop').length < 2) {
          throw new Error('Sandbox state change in progress');
        }
      },
      getStatus: async () => {
        events.push('status');
        return (statuses.shift() ?? 'running') as 'running';
      },
    } as unknown as SandboxProvider;
    const hosting = new AppHostingProvider({ runtimeProvider: () => runtime, sleep: async () => {} });

    await hosting.stop('platinum', 'box-1');

    expect(events).toEqual(['stop', 'status', 'stop']);
  });

  test('preserves a stop error while the provider still reports running', async () => {
    const events: string[] = [];
    const runtime = {
      stop: async () => {
        events.push('stop');
        throw new Error('provider stop failed');
      },
      getStatus: async () => {
        events.push('status');
        return 'running' as const;
      },
    } as unknown as SandboxProvider;
    const hosting = new AppHostingProvider({
      runtimeProvider: () => runtime,
      sleep: async () => {},
      stopSettleTimeoutMs: 0,
    });

    expect(hosting.stop('platinum', 'box-1')).rejects.toThrow('provider stop failed (provider status: running)');
    expect(events).toEqual(['stop', 'status']);
  });

  test('stop is a no-op when the runtime provider can no longer be constructed', async () => {
    // A legacy runtime on a provider this box has since disabled: resolving it
    // throws. Teardown must not surface that as an error — the remote sandbox is
    // unreachable and effectively gone.
    let resolveCalls = 0;
    const hosting = new AppHostingProvider({
      runtimeProvider: () => {
        resolveCalls += 1;
        throw new Error('Platinum provider requires PLATINUM_API_KEY to be set.');
      },
    });

    await hosting.stop('platinum', 'box-1');

    expect(resolveCalls).toBe(1);
  });

  test('rejects a stop immediately when the provider cannot pause App sandboxes', async () => {
    let stopCalls = 0;
    let sleepCalls = 0;
    const runtime = {
      capabilities: { appPauseSupported: false },
      stop: async () => { stopCalls += 1; },
      getStatus: async () => 'running' as const,
    } as unknown as SandboxProvider;
    const hosting = new AppHostingProvider({
      runtimeProvider: () => runtime,
      sleep: async () => { sleepCalls += 1; },
    });

    await expect(hosting.stop('cn-e2b', 'box-1')).rejects.toThrow('cannot pause App sandboxes');
    expect(hosting.canPause('cn-e2b')).toBe(false);
    expect(stopCalls).toBe(0);
    expect(sleepCalls).toBe(0);
  });

  test('assumes App pause support when the provider omits the capability', async () => {
    const { hosting } = dependencies();
    expect(hosting.canPause('platinum')).toBe(true);
  });

  test('rejects a terminal provider stop error without polling', async () => {
    let statusCalls = 0;
    let sleepCalls = 0;
    const runtime = {
      stop: async () => {
        throw Object.assign(new Error('pauseSession is not enabled'), { status: 400 });
      },
      getStatus: async () => {
        statusCalls += 1;
        return 'running' as const;
      },
    } as unknown as SandboxProvider;
    const hosting = new AppHostingProvider({
      runtimeProvider: () => runtime,
      sleep: async () => { sleepCalls += 1; },
    });

    await expect(hosting.stop('platinum', 'box-1')).rejects.toThrow('pauseSession is not enabled');
    expect(statusCalls).toBe(0);
    expect(sleepCalls).toBe(0);
  });

  test('remove is a no-op when the runtime provider can no longer be constructed', async () => {
    const hosting = new AppHostingProvider({
      runtimeProvider: () => {
        throw new Error('Platinum provider requires PLATINUM_API_KEY to be set.');
      },
    });

    // Resolves rather than rejecting; nothing to assert beyond no throw.
    await hosting.remove('platinum', 'box-1');
  });

  test('polls authenticated appd status until the runtime is ready', async () => {
    const { hosting, ingressCalls, fetchCalls } = dependencies();
    const status = await hosting.waitUntilReady('platinum', 'box-1', 'runtime-1', 1_000);

    expect(status).toEqual({ status: 'running', ready: true });
    expect(ingressCalls).toHaveLength(2);
    expect(ingressCalls[0].request.port).toBe(APP_CONTROL_PORT);
    const headers = fetchCalls[0].init.headers as Record<string, string>;
    expect(headers).toMatchObject({
      'x-provider-auth': 'provider-token',
      Authorization: `Bearer ${appControlToken('runtime-1', secret)}`,
    });
  });

  test('an App started before a master-key rotation is still controlled with its previous-key bearer', async () => {
    const runtime = {
      resolveIngress: async () => ({ url: 'https://control.test', headers: {}, effectivePort: 7331 }),
    } as unknown as SandboxProvider;
    const sent: string[] = [];
    const oldBearer = `Bearer ${appControlToken('runtime-1', 'the-previous-master-key')}`;
    const hosting = new AppHostingProvider({
      runtimeProvider: () => runtime,
      controlSecret: secret,
      previousControlSecrets: ['the-previous-master-key'],
      fetch: (async (_url: string, init: RequestInit) => {
        const auth = (init.headers as Record<string, string>).Authorization!;
        sent.push(auth);
        return auth === oldBearer
          ? Response.json({ status: 'running', ready: true })
          : new Response('unauthorized', { status: 401 });
      }) as unknown as typeof globalThis.fetch,
    });

    expect(await hosting.status('platinum', 'box-1', 'runtime-1')).toEqual({ status: 'running', ready: true });
    expect(sent).toEqual([`Bearer ${appControlToken('runtime-1', secret)}`, oldBearer]);
  });

  test('without a previous key a 401 is returned as it is, with no second attempt', async () => {
    const runtime = {
      resolveIngress: async () => ({ url: 'https://control.test', headers: {}, effectivePort: 7331 }),
    } as unknown as SandboxProvider;
    let calls = 0;
    const hosting = new AppHostingProvider({
      runtimeProvider: () => runtime,
      controlSecret: secret,
      previousControlSecrets: [],
      fetch: (async () => {
        calls += 1;
        return new Response('unauthorized', { status: 401 });
      }) as unknown as typeof globalThis.fetch,
    });

    await expect(hosting.status('platinum', 'box-1', 'runtime-1')).rejects.toThrow('kortix-appd status returned 401');
    expect(calls).toBe(1);
  });

  test('restarts appd when the provider is running but the control endpoint is unavailable', async () => {
    const events: string[] = [];
    const runtime = {
      resolveIngress: async () => ({ url: 'https://control.test', headers: {}, effectivePort: 7331 }),
      ensureAppRuntimeStarted: async () => { events.push('bootstrap'); },
    } as unknown as SandboxProvider;
    const responses = [
      new Response('upstream unreachable', { status: 502 }),
      Response.json({ status: 'running', ready: true }),
    ];
    const hosting = new AppHostingProvider({
      runtimeProvider: () => runtime,
      controlSecret: secret,
      fetch: (async () => responses.shift()!) as unknown as typeof globalThis.fetch,
      sleep: async () => {},
    });

    await hosting.waitUntilReady('platinum', 'box-1', 'runtime-1', 1_000);

    expect(events).toEqual(['bootstrap']);
  });

  test('restarts appd in place with the restored env when the provider cannot pause', async () => {
    const events: string[] = [];
    const execCommands: string[][] = [];
    const startOptions: Array<{ envVars?: Record<string, string> } | undefined> = [];
    const runtime = {
      capabilities: { appEnvOnRestart: true, appPauseSupported: false },
      ensureRunning: async (externalId: string) => { events.push(`ensureRunning:${externalId}`); },
      getStatus: async () => {
        events.push('status');
        return 'running' as const;
      },
      exec: async (externalId: string, command: string[]) => {
        events.push(`exec:${externalId}`);
        execCommands.push(command);
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      ensureAppRuntimeStarted: async (
        externalId: string,
        opts?: { envVars?: Record<string, string> },
      ) => {
        events.push(`appd:${externalId}`);
        startOptions.push(opts);
      },
      resolveIngress: async () => {
        events.push('ingress');
        return { url: 'https://control.test', headers: {}, effectivePort: APP_CONTROL_PORT };
      },
      stop: async () => { events.push('stop'); },
    } as unknown as SandboxProvider;
    const hosting = new AppHostingProvider({
      runtimeProvider: () => runtime,
      controlSecret: secret,
      restoreAppEnv: async () => ({
        runtimeId: 'runtime-9',
        controlTokenHash: appControlTokenHash(appControlToken('runtime-9', secret)),
        envVars: {
          KORTIX_APP_SPEC: '{"target_port":3000}',
          DATABASE_URL: 'postgres://synthetic',
        },
      }),
      fetch: (async () => Response.json({ status: 'running', ready: true })) as unknown as typeof globalThis.fetch,
    });

    const status = await hosting.restartSupervisor('cn-e2b', 'box-9', 'runtime-9');

    expect(status).toEqual({ status: 'running', ready: true });
    expect(events).toEqual([
      'ensureRunning:box-9',
      'status',
      'exec:box-9',
      'appd:box-9',
      'ingress',
    ]);
    expect(execCommands).toHaveLength(1);
    expect(execCommands[0]?.slice(0, 2)).toEqual(['/bin/sh', '-c']);
    expect(startOptions).toEqual([{
      envVars: {
        KORTIX_APP_SPEC: '{"target_port":3000}',
        DATABASE_URL: 'postgres://synthetic',
        KORTIX_APPD_TOKEN: appControlToken('runtime-9', secret),
      },
    }]);
  });

  test('does not launch a second appd when the old supervisor fails to stop', async () => {
    let launches = 0;
    const runtime = {
      capabilities: { appEnvOnRestart: true, appPauseSupported: false },
      ensureRunning: async () => {},
      getStatus: async () => 'running' as const,
      exec: async () => ({ exitCode: 1, stdout: '', stderr: 'kortix-appd did not exit' }),
      ensureAppRuntimeStarted: async () => { launches += 1; },
    } as unknown as SandboxProvider;
    const hosting = new AppHostingProvider({
      runtimeProvider: () => runtime,
      restoreAppEnv: async () => null,
    });

    await expect(hosting.restartSupervisor('cn-e2b', 'box-9', 'runtime-9'))
      .rejects.toThrow('Stopping kortix-appd failed (exit 1: kortix-appd did not exit)');
    expect(launches).toBe(0);
  });

  test('rebuilds the supervisor env from durable state when a provider needs it after restart', async () => {
    const oldSecret = 'previous-test-secret-at-least-sixteen';
    const calls: Array<{ externalId: string; opts?: { envVars?: Record<string, string> } }> = [];
    const runtime = {
      capabilities: { appEnvOnRestart: true },
      start: async () => {},
      getStatus: async () => 'running',
      ensureAppRuntimeStarted: async (
        externalId: string,
        opts?: { envVars?: Record<string, string> },
      ) => {
        calls.push({ externalId, opts });
      },
    } as unknown as SandboxProvider;
    const hosting = new AppHostingProvider({
      runtimeProvider: () => runtime,
      controlSecret: secret,
      previousControlSecrets: [oldSecret],
      restoreAppEnv: async () => ({
        runtimeId: 'runtime-9',
        controlTokenHash: appControlTokenHash(appControlToken('runtime-9', oldSecret)),
        envVars: {
          KORTIX_APP_SPEC: '{"target_port":3000}',
          DATABASE_URL: 'postgres://synthetic',
        },
      }),
    });

    await hosting.start('cn-e2b', 'box-9');

    expect(calls).toEqual([{
      externalId: 'box-9',
      opts: {
        envVars: {
          KORTIX_APP_SPEC: '{"target_port":3000}',
          DATABASE_URL: 'postgres://synthetic',
          KORTIX_APPD_TOKEN: appControlToken('runtime-9', oldSecret),
        },
      },
    }]);
  });

  test('does not rebuild the supervisor env for a provider that keeps it across restarts', async () => {
    let restoreCalls = 0;
    const calls: Array<{ envVars?: Record<string, string> } | undefined> = [];
    const runtime = {
      capabilities: {},
      start: async () => {},
      getStatus: async () => 'running',
      ensureAppRuntimeStarted: async (
        _externalId: string,
        opts?: { envVars?: Record<string, string> },
      ) => {
        calls.push(opts);
      },
    } as unknown as SandboxProvider;
    const hosting = new AppHostingProvider({
      runtimeProvider: () => runtime,
      restoreAppEnv: async () => {
        restoreCalls += 1;
        return null;
      },
    });

    await hosting.start('platinum', 'box-1');

    expect(restoreCalls).toBe(0);
    expect(calls).toEqual([undefined]);
  });

  test('passes the rebuilt env when waitUntilReady restarts a dead supervisor', async () => {
    const calls: Array<{ envVars?: Record<string, string> } | undefined> = [];
    let restoreCalls = 0;
    const runtime = {
      capabilities: { appEnvOnRestart: true },
      resolveIngress: async () => ({ url: 'https://control.test', headers: {}, effectivePort: 7331 }),
      ensureAppRuntimeStarted: async (
        _externalId: string,
        opts?: { envVars?: Record<string, string> },
      ) => {
        calls.push(opts);
      },
    } as unknown as SandboxProvider;
    const responses = [
      new Response('upstream unreachable', { status: 502 }),
      Response.json({ status: 'running', ready: true }),
    ];
    const hosting = new AppHostingProvider({
      runtimeProvider: () => runtime,
      controlSecret: secret,
      fetch: (async () => responses.shift()!) as unknown as typeof globalThis.fetch,
      restoreAppEnv: async () => {
        restoreCalls += 1;
        return {
          runtimeId: 'runtime-1',
          controlTokenHash: appControlTokenHash(appControlToken('runtime-1', secret)),
          envVars: { KORTIX_APP_SPEC: '{"target_port":3000}' },
        };
      },
      sleep: async () => {},
    });

    await hosting.waitUntilReady('cn-e2b', 'box-1', 'runtime-1', 1_000);

    expect(restoreCalls).toBe(1);
    expect(calls).toEqual([{
      envVars: {
        KORTIX_APP_SPEC: '{"target_port":3000}',
        KORTIX_APPD_TOKEN: appControlToken('runtime-1', secret),
      },
    }]);
  });
});
