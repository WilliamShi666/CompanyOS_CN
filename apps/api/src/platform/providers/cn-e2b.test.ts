import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { resolveCnE2bConfig, type CnE2bPresetEnvOverrides } from './cn-e2b-presets';
import { CnE2bProvider, parseConnectProcessFrames } from './cn-e2b';
import { SandboxTemplateNotFoundError, SnapshotStillBuildingError } from './contract';

function makeConfig(overrides: CnE2bPresetEnvOverrides = {}) {
  return resolveCnE2bConfig({
    preset: 'aliyun-acs',
    apiKey: 'e2b_test_secret_key_123456',
    apiUrl: 'https://api.cn-hangzhou.sandbox.aliyuncs.com',
    domain: 'cn-hangzhou.sandbox.aliyuncs.com',
    region: 'cn-hangzhou',
    defaultTemplate: 'tpl-default-1',
    myKortixTemplate: 'tpl-mykortix-1',
    privateTraffic: true,
    autoResume: true,
    wsProactiveRotateMs: 48_000,
    ...overrides,
  });
}

function encodeFrame(msg: unknown): Uint8Array<ArrayBuffer> {
  const payload = new TextEncoder().encode(JSON.stringify(msg));
  const out = new Uint8Array(5 + payload.length);
  out[0] = 0;
  new DataView(out.buffer).setUint32(1, payload.length, false);
  out.set(payload, 5);
  return out;
}

function makeScriptedProvider(
  handler: (path: string, method: string, call: number) => Response | Promise<Response>,
) {
  const requests: Array<{ method: string; path: string }> = [];
  const provider = new CnE2bProvider({
    resolveConfig: () => makeConfig(),
    pollIntervalMs: 1,
    startTimeoutMs: 200,
    retryDelayMs: () => 0,
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      const parsed = new URL(String(url));
      const method = init?.method ?? 'GET';
      requests.push({ method, path: parsed.pathname });
      return handler(parsed.pathname, method, requests.length);
    }) as typeof fetch,
  });
  return { provider, requests };
}

describe('CnE2bProvider', () => {
  afterEach(() => {
    setSystemTime();
  });
  test('declares ACS Express capabilities (48s rotate, 58s max, strip attachment, autoResume)', () => {
    const provider = new CnE2bProvider({ resolveConfig: () => makeConfig() });
    expect(provider.name).toBe('cn-e2b');
    expect(provider.ingressCacheTtlMs).toBe(4 * 60_000);
    expect(provider.capabilities).toEqual({
      workspaceVolumes: false,
      nativeDriveMounts: false,
      liveVolumeAttach: false,
      binaryPatchSwap: false,
      appVolumes: false,
      stableEgressIp: false,
      wsKeepaliveMs: 25_000,
      wsMaxLifetimeMs: 58_000,
      wsProactiveRotateMs: 48_000,
      stripAttachmentDisposition: true,
      autoResumeOnHttp: true,
      appEnvOnRestart: true,
      appPauseSupported: false,
      outboundNetworkPolicy: true,
    });
  });

  test('create() sends allowPublicTraffic:false, lifecycle autoResume, desktop allowed hosts, and caches tokens', async () => {
    const requests: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      ownershipMarker: async () => 'v2-owner-hash',
      serviceKeyForExternalId: async () => 'svc_key_1',
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const parsed = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        requests.push({ url: String(url), method: init?.method ?? 'GET', body: parsed });
        return new Response(
          JSON.stringify({
            sandboxID: 'sbx-cn-1',
            templateID: 'tpl-default-1',
            domain: 'cn-hangzhou.sandbox.aliyuncs.com',
            envdAccessToken: 'envd_tok_secret_value',
            trafficAccessToken: 'traffic_tok_secret_value',
          }),
          { status: 201 },
        );
      }) as typeof fetch,
    });

    const result = await provider.create({
      accountId: 'acct-1',
      userId: 'user-1',
      name: 'session-1',
      sandboxId: 'sbx-uuid-1',
      envVars: { KORTIX_TOKEN: 'kortix_session_tok' },
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('https://api.cn-hangzhou.sandbox.aliyuncs.com/sandboxes');
    expect(requests[0]?.body.network).toEqual({ allowPublicTraffic: false });
    expect(requests[0]?.body.autoPause).toBe(true);
    expect(requests[0]?.body.autoResume).toEqual({ enabled: true });
    expect(requests[0]?.body.lifecycle).toBeUndefined();
    const sentEnv = requests[0]?.body.envVars as Record<string, string>;
    expect(sentEnv.KORTIX_SANDBOX_PROVIDER).toBe('cn-e2b');
    expect(sentEnv.KORTIX_DESKTOP_ALLOWED_HOSTS).toContain('.cn-hangzhou.sandbox.aliyuncs.com');
    expect(sentEnv.KORTIX_DESKTOP_ALLOWED_HOSTS).toContain('.aec.local');

    expect(result.externalId).toBe('sbx-cn-1');
    expect(result.baseUrl).toContain('/v1/p/sbx-cn-1/8000');
    expect(result.metadata.cnE2bTrafficAccessToken).toBe('traffic_tok_secret_value');

    const ingress = await provider.resolveIngress('sbx-cn-1', { port: 6901, transport: 'websocket' });
    expect(ingress.url).toBe('https://6901-sbx-cn-1.cn-hangzhou.sandbox.aliyuncs.com');
    expect(ingress.headers).toEqual({ 'e2b-traffic-access-token': 'traffic_tok_secret_value' });
    expect(ingress.websocket?.proactiveRotateMs).toBe(48_000);

    const ptyIngress = await provider.resolveIngress('sbx-cn-1', {
      port: 3000,
      path: '/kortix/pty/p1/connect',
      transport: 'websocket',
    });
    expect(ptyIngress.effectivePort).toBe(8000);
    expect(ptyIngress.url).toBe('https://8000-sbx-cn-1.cn-hangzhou.sandbox.aliyuncs.com');
    expect(ptyIngress.headers).toEqual({ 'e2b-traffic-access-token': 'traffic_tok_secret_value' });
    expect(ptyIngress.websocket).toEqual({
      keepaliveMs: 25_000,
      proactiveRotateMs: 48_000,
      queryDefaults: { cursor: '0' },
    });
    expect('userContextQueryParam' in (ptyIngress.websocket ?? {})).toBe(false);

    const daemonWsRoute = provider.routeIngress({
      port: 8000,
      path: '/kortix/chrome/bridge',
      transport: 'websocket',
    });
    expect(daemonWsRoute).toEqual({
      effectivePort: 8000,
      websocket: {
        keepaliveMs: 25_000,
        proactiveRotateMs: 48_000,
      },
    });
    expect('userContextQueryParam' in (daemonWsRoute.websocket ?? {})).toBe(false);

    const endpoint = await provider.resolveEndpoint('sbx-cn-1');
    expect(endpoint.headers['e2b-traffic-access-token']).toBe('traffic_tok_secret_value');
    expect(endpoint.headers.Authorization).toBe('Bearer svc_key_1');
  });

  test('create() omits autoPause and autoResume for App workloads', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      ownershipMarker: async () => 'v2-owner-hash',
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            sandboxID: 'sbx-app-1',
            templateID: 'kortix-appimg-test-1',
            envdAccessToken: 'envd_app_tok',
          }),
          { status: 201 },
        );
      }) as typeof fetch,
    });

    const result = await provider.create({
      accountId: 'acct-1',
      userId: 'user-1',
      name: 'app-hello-v1',
      snapshot: 'kortix-appimg-test-1',
      workloadType: 'app',
      envVars: { KORTIX_APPD_TOKEN: 'appd_tok' },
    });

    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.templateID).toBe('kortix-appimg-test-1');
    expect(bodies[0]?.metadata).toMatchObject({ 'kortix.workload': 'app' });
    expect('autoPause' in (bodies[0] ?? {})).toBe(false);
    expect('autoResume' in (bodies[0] ?? {})).toBe(false);
    expect(result.baseUrl).toContain('/v1/p/sbx-app-1/8080');
  });

  test('create() respects privateTraffic:false and maps 404/409 building errors while redacting secrets', async () => {
    const providerPublic = new CnE2bProvider({
      resolveConfig: () => makeConfig({ privateTraffic: false, autoResume: false }),
      ownershipMarker: async () => 'v2-owner-hash',
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body.network).toBeUndefined();
        expect(body.autoPause).toBe(true);
        expect(body.autoResume).toEqual({ enabled: false });
        return new Response(
          JSON.stringify({
            sandboxID: 'sbx-pub-1',
            templateID: 'tpl-default-1',
            envdAccessToken: 'envd_pub_tok',
          }),
          { status: 201 },
        );
      }) as typeof fetch,
    });
    await providerPublic.create({
      accountId: 'a',
      userId: 'u',
      name: 's',
      envVars: { KORTIX_TOKEN: 'tok' },
    });
    const pubIngress = await providerPublic.resolveIngress('sbx-pub-1', { port: 3211, transport: 'http' });
    expect(pubIngress.headers).toEqual({});

    const missingTplProvider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      ownershipMarker: async () => 'v2-owner-hash',
      fetch: (async () => new Response('template missing', { status: 404 })) as unknown as typeof fetch,
    });
    await expect(
      missingTplProvider.create({
        accountId: 'a',
        userId: 'u',
        name: 's',
        envVars: { KORTIX_TOKEN: 'tok' },
      }),
    ).rejects.toBeInstanceOf(SandboxTemplateNotFoundError);

    const buildingProvider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      ownershipMarker: async () => 'v2-owner-hash',
      fetch: (async () =>
        new Response('template is building e2b_test_secret_key_123456', { status: 409 })) as unknown as typeof fetch,
    });
    let thrown: unknown;
    try {
      await buildingProvider.create({
        accountId: 'a',
        userId: 'u',
        name: 's',
        envVars: { KORTIX_TOKEN: 'tok' },
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(SnapshotStillBuildingError);
    expect((thrown as Error).message).not.toContain('e2b_test_secret_key_123456');
  });

  test('create() merges the environment network policy with privateTraffic', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      ownershipMarker: async () => 'v2-owner-hash',
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify({ sandboxID: 'sbx-net-1', templateID: 'tpl-default-1' }),
          { status: 201 },
        );
      }) as typeof fetch,
    });

    await provider.create({
      accountId: 'a',
      userId: 'u',
      name: 'restricted',
      envVars: { KORTIX_TOKEN: 'tok' },
      network: { allowOut: ['registry.npmjs.org'], denyOut: ['0.0.0.0/0'] },
    });

    expect(bodies[0]?.network).toEqual({
      allowPublicTraffic: false,
      allowOut: ['registry.npmjs.org'],
      denyOut: ['0.0.0.0/0'],
    });

    const publicBodies: Array<Record<string, unknown>> = [];
    const publicProvider = new CnE2bProvider({
      resolveConfig: () => makeConfig({ privateTraffic: false }),
      ownershipMarker: async () => 'v2-owner-hash',
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        publicBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify({ sandboxID: 'sbx-net-2', templateID: 'tpl-default-1' }),
          { status: 201 },
        );
      }) as typeof fetch,
    });

    await publicProvider.create({
      accountId: 'a',
      userId: 'u',
      name: 'deny-only',
      envVars: { KORTIX_TOKEN: 'tok' },
      network: { allowOut: [], denyOut: ['10.0.0.0/8'] },
    });

    expect(publicBodies[0]?.network).toEqual({
      denyOut: ['10.0.0.0/8'],
    });
  });

  test('create() refuses a network policy on a preset that does not enforce it', async () => {
    let requested = false;
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig({ preset: 'tencent-ags' }),
      ownershipMarker: async () => 'v2-owner-hash',
      fetch: (async () => {
        requested = true;
        return new Response('{}', { status: 201 });
      }) as unknown as typeof fetch,
    });

    await expect(
      provider.create({
        accountId: 'a',
        userId: 'u',
        name: 'restricted',
        envVars: { KORTIX_TOKEN: 'tok' },
        network: { allowOut: ['registry.npmjs.org'], denyOut: ['0.0.0.0/0'] },
      }),
    ).rejects.toThrow('[network-policy]');
    expect(requested).toBe(false);
  });

  test('updateNetwork() PUTs the flat egress policy and maps paused 409 to not-running', async () => {
    const requests: Array<{ url: string; method: string; body: unknown }> = [];
    let response: Response = new Response(null, { status: 204 });
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: String(url),
          method: init?.method ?? 'GET',
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return response;
      }) as typeof fetch,
    });

    expect(
      await provider.updateNetwork('sbx-net-1', {
        network: { allowOut: ['registry.npmjs.org'], denyOut: ['0.0.0.0/0'] },
      }),
    ).toBe('applied');
    expect(requests[0]).toEqual({
      url: 'https://api.cn-hangzhou.sandbox.aliyuncs.com/sandboxes/sbx-net-1/network',
      method: 'PUT',
      body: { allowOut: ['registry.npmjs.org'], denyOut: ['0.0.0.0/0'] },
    });

    expect(await provider.updateNetwork('sbx-net-1', {})).toBe('applied');
    expect(requests[1]).toEqual({
      url: 'https://api.cn-hangzhou.sandbox.aliyuncs.com/sandboxes/sbx-net-1/network',
      method: 'PUT',
      body: {},
    });

    response = new Response(
      JSON.stringify({ code: 409, message: 'network update is only supported for running sandboxes' }),
      { status: 409 },
    );
    expect(
      await provider.updateNetwork('sbx-net-1', {
        network: { allowOut: [], denyOut: ['10.0.0.0/8'] },
      }),
    ).toBe('not-running');
    expect(requests[2]?.body).toEqual({ denyOut: ['10.0.0.0/8'] });

    response = new Response('conflict', { status: 409 });
    await expect(
      provider.updateNetwork('sbx-net-1', {
        network: { allowOut: [], denyOut: ['10.0.0.0/8'] },
      }),
    ).rejects.toThrow('network update failed (409)');

    response = new Response('sandbox missing e2b_test_secret_key_123456', { status: 404 });
    let thrown: unknown;
    try {
      await provider.updateNetwork('sbx-net-1', {
        network: { allowOut: [], denyOut: ['10.0.0.0/8'] },
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain('network update failed (404)');
    expect((thrown as Error).message).not.toContain('e2b_test_secret_key_123456');
  });

  test('updateNetwork() refuses a network policy on a preset that does not enforce it', async () => {
    let requested = false;
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig({ preset: 'tencent-ags' }),
      fetch: (async () => {
        requested = true;
        return new Response(null, { status: 204 });
      }) as unknown as typeof fetch,
    });

    await expect(
      provider.updateNetwork('sbx-net-1', {
        network: { allowOut: [], denyOut: ['10.0.0.0/8'] },
      }),
    ).rejects.toThrow('[network-policy]');
    expect(requested).toBe(false);
  });

  test('create() resolves known internal snapshot namespaces to configured cn-e2b template ids', async () => {
    const sentTemplateIds: unknown[] = [];
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      ownershipMarker: async () => 'v2-owner-hash',
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        sentTemplateIds.push(body.templateID);
        return new Response(
          JSON.stringify({
            sandboxID: `sbx-template-${sentTemplateIds.length}`,
            templateID: body.templateID,
            envdAccessToken: `envd_tok_${sentTemplateIds.length}`,
          }),
          { status: 201 },
        );
      }) as typeof fetch,
    });

    await provider.create({
      accountId: 'acct-1',
      userId: 'user-1',
      name: 'session-default',
      snapshot: 'kortix-default-2ecbdb078bc4',
      envVars: { KORTIX_TOKEN: 'tok-default' },
    });
    await provider.create({
      accountId: 'acct-1',
      userId: 'user-1',
      name: 'session-mykortix',
      snapshot: 'kortix-mykortix-dev-hash1',
      envVars: { KORTIX_TOKEN: 'tok-mykortix' },
    });
    await provider.create({
      accountId: 'acct-1',
      userId: 'user-1',
      name: 'session-unknown',
      snapshot: 'kortix-tpl-custom-hash1',
      envVars: { KORTIX_TOKEN: 'tok-custom' },
    });

    expect(sentTemplateIds).toEqual([
      'tpl-default-1',
      'tpl-mykortix-1',
      'kortix-tpl-custom-hash1',
    ]);
  });

  test('resolveIngress fails closed when privateTraffic is true and trafficAccessToken is missing', async () => {
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig({ privateTraffic: true }),
      loadSandboxMetadata: async () => null,
      fetch: (async () => new Response(JSON.stringify({ state: 'running' }), { status: 200 })) as unknown as typeof fetch,
    });
    await expect(
      provider.resolveIngress('sbx-no-token', { port: 8000, transport: 'http' }),
    ).rejects.toThrow('Missing trafficAccessToken');
  });

  test('isNotRunningResponse() and classifyProxyResponse() query GET /sandboxes/{id} instead of guessing on 500', async () => {
    let remoteStatus = 200;
    let remoteState = 'paused';
    let getCalls = 0;

    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      fetch: (async (url: string | URL | Request) => {
        if (String(url).endsWith('/sandboxes/sbx-1')) {
          getCalls += 1;
          if (remoteStatus === 404) return new Response('not found', { status: 404 });
          return new Response(JSON.stringify({ sandboxID: 'sbx-1', state: remoteState }), {
            status: remoteStatus,
          });
        }
        return new Response('unexpected', { status: 500 });
      }) as typeof fetch,
    });

    const pausedRes = new Response(
      JSON.stringify({ Code: 'InternalServerError', Message: 'an internal error has occurred' }),
      { status: 500, headers: { 'x-fc-error-type': 'FCCommonError' } },
    );
    expect(await provider.classifyProxyResponse(pausedRes, { externalId: 'sbx-1', port: 8000 })).toEqual({
      kind: 'not-running',
      safeToRetryWrite: true,
      reason: 'cn_e2b_sandbox_paused',
    });
    expect(getCalls).toBe(1);

    remoteStatus = 404;
    const killedRes = new Response(
      JSON.stringify({ Code: 'InternalServerError', Message: 'an internal error has occurred' }),
      { status: 500, headers: { 'x-fc-error-type': 'InvocationError' } },
    );
    expect(await provider.classifyProxyResponse(killedRes, { externalId: 'sbx-1', port: 8000 })).toEqual({
      kind: 'dead',
      safeToRetryWrite: false,
      reason: 'cn_e2b_sandbox_removed',
    });
    expect(getCalls).toBe(2);

    remoteStatus = 200;
    remoteState = 'running';
    const appErrWithHeader = new Response('err', {
      status: 500,
      headers: { 'x-fc-error-type': 'FCCommonError' },
    });
    expect(await provider.classifyProxyResponse(appErrWithHeader, { externalId: 'sbx-1', port: 3000 })).toBeNull();
    expect(getCalls).toBe(3);

    // Genuine app 500 without gateway error header does NOT trigger control-plane lookup
    const bareApp500 = new Response('app crash', { status: 500 });
    expect(await provider.classifyProxyResponse(bareApp500, { externalId: 'sbx-1', port: 3000 })).toBeNull();
    expect(getCalls).toBe(3);

    // 404 SandboxNotFound returns dead directly without extra GET
    const notFoundRes = new Response(JSON.stringify({ Code: 'SandboxNotFound' }), { status: 404 });
    expect(await provider.classifyProxyResponse(notFoundRes, { externalId: 'sbx-1', port: 8000 })).toEqual({
      kind: 'dead',
      safeToRetryWrite: false,
      reason: 'cn_e2b_sandbox_removed',
    });
    expect(getCalls).toBe(3);

    // 403 token rejection returns auth-failed
    const forbiddenRes = new Response('session ingress denied: missing e2b-traffic-access-token header', {
      status: 403,
    });
    expect(await provider.classifyProxyResponse(forbiddenRes, { externalId: 'sbx-1', port: 8000 })).toEqual({
      kind: 'auth-failed',
      safeToRetryWrite: true,
      reason: 'cn_e2b_traffic_token_rejected',
    });
  });

  test('stop(), start(), renewLifecycle(), and remove() obey deep sleep and never wake paused box', async () => {
    let state = 'running';
    const calls: string[] = [];
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      pollIntervalMs: 1,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${u.replace('https://api.cn-hangzhou.sandbox.aliyuncs.com', '')}`);
        if (u.endsWith('/pause') && method === 'POST') {
          state = 'paused';
          return new Response(null, { status: 204 });
        }
        if (u.endsWith('/resume') && method === 'POST') {
          state = 'running';
          return new Response(JSON.stringify({ sandboxID: 'sbx-lc', state: 'running' }), { status: 200 });
        }
        if (u.endsWith('/timeout') && method === 'POST') {
          return new Response(null, { status: 204 });
        }
        if (u.endsWith('/sandboxes/sbx-lc') && method === 'GET') {
          return new Response(JSON.stringify({ sandboxID: 'sbx-lc', state }), { status: 200 });
        }
        if (u.endsWith('/sandboxes/sbx-lc') && method === 'DELETE') {
          state = 'deleted';
          return new Response(null, { status: 204 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    });

    await provider.stop('sbx-lc');
    expect(state).toBe('paused');

    // renewLifecycle MUST NOT call /timeout or wake a paused sandbox
    await provider.renewLifecycle('sbx-lc');
    expect(calls.some((c) => c.includes('/timeout'))).toBe(false);

    await provider.start('sbx-lc');
    expect(state).toBe('running');

    await provider.renewLifecycle('sbx-lc');
    expect(calls.some((c) => c === 'POST /sandboxes/sbx-lc/timeout')).toBe(true);

    await provider.remove('sbx-lc');
    expect(calls.some((c) => c === 'DELETE /sandboxes/sbx-lc')).toBe(true);
  });

  test('exec() and execBackground() talk ConnectRPC to envd :49983 with sudo -n and X-Access-Token', async () => {
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const frames = new Uint8Array([
      ...encodeFrame({ event: { start: { pid: 4242 } } }),
      ...encodeFrame({
        event: {
          data: {
            stdout: Buffer.from('hello-envd\n').toString('base64'),
            stderr: '',
          },
        },
      }),
      ...encodeFrame({ event: { end: { exitCode: 0, exited: true } } }),
    ]);

    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      loadSandboxMetadata: async () => ({
        cnE2bDomain: 'cn-hangzhou.sandbox.aliyuncs.com',
        cnE2bTrafficAccessToken: 'traffic_tok',
        cnE2bEnvdAccessToken: 'envd_tok',
      }),
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: String(url),
          headers: (init?.headers ?? {}) as Record<string, string>,
        });
        return new Response(frames, {
          status: 200,
          headers: { 'content-type': 'application/connect+json' },
        });
      }) as typeof fetch,
    });

    const res = await provider.exec('sbx-exec', ['echo', 'hi'], { timeoutMs: 5_000 });
    expect(res).toEqual({ exitCode: 0, stdout: 'hello-envd\n', stderr: '' });
    expect(requests[0]?.url).toBe('https://49983-sbx-exec.cn-hangzhou.sandbox.aliyuncs.com/process.Process/Start');
    expect(requests[0]?.headers['X-Access-Token']).toBe('envd_tok');
    expect(requests[0]?.headers['e2b-traffic-access-token']).toBe('traffic_tok');

    // Background execution returns immediately on StartEvent even if stream stays open
    const parsed = parseConnectProcessFrames(frames);
    expect(parsed.pid).toBe(4242);
    await provider.execBackground('sbx-exec', ['/kortix/bin/kortix-appd', '--daemon']);
  });

  test('restartRuntime() SIGKILLs the guest daemon through envd so the supervisor relaunches it', async () => {
    const requests: Array<{
      url: string;
      headers: Record<string, string>;
      process: { cmd: string; args: string[] };
    }> = [];
    const frames = new Uint8Array([
      ...encodeFrame({ event: { start: { pid: 4242 } } }),
      ...encodeFrame({
        event: {
          data: {
            stdout: Buffer.from('killed: 4242\n').toString('base64'),
            stderr: '',
          },
        },
      }),
      ...encodeFrame({ event: { end: { exitCode: 0, exited: true } } }),
    ]);
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      loadSandboxMetadata: async () => ({
        cnE2bDomain: 'cn-hangzhou.sandbox.aliyuncs.com',
        cnE2bTrafficAccessToken: 'traffic_tok',
        cnE2bEnvdAccessToken: 'envd_tok',
      }),
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const bytes = init?.body as Uint8Array;
        const payload = JSON.parse(new TextDecoder().decode(bytes.subarray(5))) as {
          process: { cmd: string; args: string[] };
        };
        requests.push({
          url: String(url),
          headers: (init?.headers ?? {}) as Record<string, string>,
          process: payload.process,
        });
        return new Response(frames, {
          status: 200,
          headers: { 'content-type': 'application/connect+json' },
        });
      }) as typeof fetch,
    });

    await provider.restartRuntime('sbx-restart');

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(
      'https://49983-sbx-restart.cn-hangzhou.sandbox.aliyuncs.com/process.Process/Start',
    );
    expect(requests[0]?.headers['X-Access-Token']).toBe('envd_tok');
    expect(requests[0]?.process.cmd).toBe('sudo');
    expect(requests[0]?.process.args.slice(0, 4)).toEqual(['-n', '--', 'bash', '-c']);
    const script = requests[0]?.process.args[4] ?? '';
    expect(script).toContain('/opt/kortix/agent.current');
    expect(script).toContain('/usr/local/bin/kortix-agent');
    expect(script).toContain('kill -KILL');
    expect(script).not.toContain('kortix-entrypoint');
  });

  test('restartRuntime() tolerates an already-exited daemon and rejects a real exec failure', async () => {
    let exitCode = 1;
    let stdout = 'killed:\n';
    let stderr = '';
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      loadSandboxMetadata: async () => ({
        cnE2bDomain: 'cn-hangzhou.sandbox.aliyuncs.com',
        cnE2bTrafficAccessToken: 'traffic_tok',
        cnE2bEnvdAccessToken: 'envd_tok',
      }),
      fetch: (async (_url: string | URL | Request, _init?: RequestInit) => {
        const frames = new Uint8Array([
          ...encodeFrame({ event: { start: { pid: 4242 } } }),
          ...encodeFrame({
            event: {
              data: {
                stdout: Buffer.from(stdout).toString('base64'),
                stderr: Buffer.from(stderr).toString('base64'),
              },
            },
          }),
          ...encodeFrame({ event: { end: { exitCode, exited: true } } }),
        ]);
        return new Response(frames, {
          status: 200,
          headers: { 'content-type': 'application/connect+json' },
        });
      }) as typeof fetch,
    });

    await expect(provider.restartRuntime('sbx-gone')).resolves.toBeUndefined();

    exitCode = 1;
    stdout = 'killed:\n';
    stderr = 'ps: command not found\n';
    await expect(provider.restartRuntime('sbx-broken')).rejects.toThrow(
      /\[cn-e2b\] restartRuntime failed \(exit 1: killed:[\s\S]*ps: command not found/,
    );
  });

  test('listManagedRunningSandboxes() scopes strictly to managed marker + env + instance', async () => {
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      ownershipMarker: async () => 'v2-our-db',
      fetch: (async () =>
        new Response(
          JSON.stringify([
            {
              sandboxID: 'sbx-ours',
              state: 'running',
              startedAt: '2026-12-06T00:00:00Z',
              metadata: { 'kortix.managed': 'v2-our-db', 'kortix.env': 'test' },
            },
            {
              sandboxID: 'sbx-foreign-env',
              state: 'running',
              startedAt: '2026-12-06T00:00:00Z',
              metadata: { 'kortix.managed': 'v2-our-db', 'kortix.env': 'prod' },
            },
            {
              sandboxID: 'sbx-paused',
              state: 'paused',
              metadata: { 'kortix.managed': 'v2-our-db', 'kortix.env': 'test' },
            },
          ]),
          { status: 200 },
        )) as unknown as typeof fetch,
    });
    // Temporarily align INTERNAL_KORTIX_ENV with fixture via config
    const { config } = await import('../../config');
    const prevEnv = config.INTERNAL_KORTIX_ENV;
    (config as { INTERNAL_KORTIX_ENV: string }).INTERNAL_KORTIX_ENV = 'test';
    try {
      const list = await provider.listManagedRunningSandboxes();
      expect(list.map((s) => s.externalId)).toEqual(['sbx-ours']);
    } finally {
      (config as { INTERNAL_KORTIX_ENV: string }).INTERNAL_KORTIX_ENV = prevEnv;
    }
  });

  test('stop() waits past 15s (up to 120s) when pause takes 35s and tolerates pause timeout', async () => {
    setSystemTime(new Date('2026-12-07T00:00:00Z'));
    const startMs = Date.now();
    let polls = 0;

    const providerSlowPause = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      pollIntervalMs: 1,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.endsWith('/pause') && method === 'POST') {
          setSystemTime(new Date(startMs + 35_000));
          return new Response(null, { status: 204 });
        }
        if (u.endsWith('/sandboxes/sbx-slow-stop') && method === 'GET') {
          polls += 1;
          setSystemTime(new Date(Date.now() + 5_000));
          const state = Date.now() - startMs >= 45_000 ? 'paused' : 'pausing';
          return new Response(JSON.stringify({ sandboxID: 'sbx-slow-stop', state }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    });

    await providerSlowPause.stop('sbx-slow-stop');
    expect(polls).toBeGreaterThanOrEqual(2);

    setSystemTime(new Date('2026-12-07T01:00:00Z'));
    const timeoutStartMs = Date.now();
    let timeoutPolls = 0;
    const providerPauseTimeout = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      pollIntervalMs: 1,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.endsWith('/pause') && method === 'POST') {
          setSystemTime(new Date(timeoutStartMs + 35_000));
          throw new DOMException('The operation timed out.', 'TimeoutError');
        }
        if (u.endsWith('/sandboxes/sbx-timeout-stop') && method === 'GET') {
          timeoutPolls += 1;
          setSystemTime(new Date(Date.now() + 5_000));
          const state = timeoutPolls >= 2 ? 'paused' : 'pausing';
          return new Response(JSON.stringify({ sandboxID: 'sbx-timeout-stop', state }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    });

    await providerPauseTimeout.stop('sbx-timeout-stop');
    expect(timeoutPolls).toBe(2);
  });

  test('start() treats resume TimeoutError/AbortError as submitted and polls to running', async () => {
    setSystemTime(new Date('2026-12-07T02:00:00Z'));
    let polls = 0;
    const providerTimeout = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      pollIntervalMs: 1,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.endsWith('/resume') && method === 'POST') {
          setSystemTime(new Date(Date.now() + 5_000));
          throw new DOMException('The operation timed out.', 'TimeoutError');
        }
        if (u.endsWith('/sandboxes/sbx-resume-timeout') && method === 'GET') {
          polls += 1;
          setSystemTime(new Date(Date.now() + 2_000));
          const state = polls >= 2 ? 'running' : 'starting';
          return new Response(JSON.stringify({ sandboxID: 'sbx-resume-timeout', state }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    });

    await providerTimeout.start('sbx-resume-timeout');
    expect(polls).toBe(2);

    let abortPolls = 0;
    const providerAbort = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      pollIntervalMs: 1,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.endsWith('/resume') && method === 'POST') {
          throw new DOMException('The operation was aborted.', 'AbortError');
        }
        if (u.endsWith('/sandboxes/sbx-resume-abort') && method === 'GET') {
          abortPolls += 1;
          return new Response(JSON.stringify({ sandboxID: 'sbx-resume-abort', state: 'running' }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    });

    await providerAbort.start('sbx-resume-abort');
    expect(abortPolls).toBe(1);
  });

  test('ensureRunning() returns without resuming a running sandbox', async () => {
    const { provider, requests } = makeScriptedProvider(() =>
      Response.json({ sandboxID: 'sbx-running', state: 'running' }),
    );

    await provider.ensureRunning('sbx-running');

    expect(requests).toEqual([{ method: 'GET', path: '/sandboxes/sbx-running' }]);
  });

  test('ensureRunning() resumes a paused sandbox and waits for running', async () => {
    const { provider, requests } = makeScriptedProvider((_path, method) =>
      Response.json({
        sandboxID: 'sbx-paused',
        state: method === 'POST' ? 'running' : 'paused',
      }),
    );

    await provider.ensureRunning('sbx-paused');

    expect(requests).toEqual([
      { method: 'GET', path: '/sandboxes/sbx-paused' },
      { method: 'POST', path: '/sandboxes/sbx-paused/resume' },
    ]);
  });

  test('ensureRunning() waits through starting, pausing, resuming, and pending states', async () => {
    for (const transitional of ['starting', 'pausing', 'resuming', 'pending']) {
      let gets = 0;
      const { provider, requests } = makeScriptedProvider((_path, method) => {
        if (method !== 'GET') throw new Error('unexpected resume');
        gets += 1;
        return Response.json({
          sandboxID: 'sbx-transition',
          state: gets === 1 ? transitional : 'running',
        });
      });

      await provider.ensureRunning('sbx-transition');

      expect(gets).toBe(2);
      expect(requests).toEqual([
        { method: 'GET', path: '/sandboxes/sbx-transition' },
        { method: 'GET', path: '/sandboxes/sbx-transition' },
      ]);
    }
  });

  test('ensureRunning() starts once a pausing sandbox settles to paused', async () => {
    let gets = 0;
    const { provider, requests } = makeScriptedProvider((_path, method) => {
      if (method === 'POST') {
        return Response.json({ sandboxID: 'sbx-pausing', state: 'running' });
      }
      gets += 1;
      return Response.json({
        sandboxID: 'sbx-pausing',
        state: gets === 1 ? 'pausing' : 'paused',
      });
    });

    await provider.ensureRunning('sbx-pausing');

    expect(requests).toEqual([
      { method: 'GET', path: '/sandboxes/sbx-pausing' },
      { method: 'GET', path: '/sandboxes/sbx-pausing' },
      { method: 'POST', path: '/sandboxes/sbx-pausing/resume' },
    ]);
  });

  test('ensureRunning() fails closed for removed, terminal, unknown, and unreadable state', async () => {
    const cases = [
      {
        handler: () => new Response('not found', { status: 404 }),
        message: 'not found',
      },
      {
        handler: () => Response.json({ sandboxID: 'sbx-failed', state: 'failed' }),
        message: 'refusing to start',
      },
      {
        handler: () => Response.json({ sandboxID: 'sbx-weird', state: 'mystery' }),
        message: 'unknown state',
      },
      {
        handler: () => new Response('denied', { status: 403 }),
        message: 'cannot verify',
      },
    ];

    for (const item of cases) {
      const { provider, requests } = makeScriptedProvider(() => item.handler());

      await expect(provider.ensureRunning('sbx-check')).rejects.toThrow(item.message);
      expect(requests.some((request) => request.method === 'POST')).toBe(false);
    }
  });

  test('ensureRunning() fails closed when the control plane throws', async () => {
    const { provider, requests } = makeScriptedProvider(() => {
      throw new Error('network down');
    });

    await expect(provider.ensureRunning('sbx-down')).rejects.toThrow('cannot verify');
    expect(requests).toHaveLength(3);
    expect(requests.every((request) => request.method === 'GET')).toBe(true);
  });

  test('ensureRunning() starts directly when the wake reason is cn_e2b_sandbox_paused', async () => {
    const { provider, requests } = makeScriptedProvider((_path, method) => {
      if (method === 'POST') {
        return Response.json({ sandboxID: 'sbx-paused-reason', state: 'running' });
      }
      throw new Error('GET should not run');
    });

    await provider.ensureRunning('sbx-paused-reason', 'cn_e2b_sandbox_paused');

    expect(requests).toEqual([
      { method: 'POST', path: '/sandboxes/sbx-paused-reason/resume' },
    ]);
  });

  test('isNotRunningError() recognizes the cn-e2b paused verdict in strings, objects, and errors', () => {
    const provider = new CnE2bProvider({ resolveConfig: () => makeConfig() });

    expect(provider.isNotRunningError('cn_e2b_sandbox_paused')).toBe(true);
    expect(provider.isNotRunningError({ reason: 'cn_e2b_sandbox_paused' })).toBe(true);
    expect(provider.isNotRunningError(new Error('gateway: cn_e2b_sandbox_paused'))).toBe(true);
    expect(provider.isNotRunningError('paused')).toBe(false);
    expect(provider.isNotRunningError({ message: 'something else' })).toBe(false);
    expect(provider.isNotRunningError(null)).toBe(false);
  });

  test('create() wire-serializes cpuCount, memoryMB, and diskSizeMB when resourceSpec is set and omits them otherwise (Aliyun ignores them on 201)', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      ownershipMarker: async () => 'v2-owner-hash',
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            sandboxID: 'sbx-spec-1',
            templateID: 'tpl-default-1',
            envdAccessToken: 'envd_tok_spec',
          }),
          { status: 201 },
        );
      }) as typeof fetch,
    });

    await provider.create({
      accountId: 'acct-1',
      userId: 'user-1',
      name: 'app-1',
      envVars: { KORTIX_TOKEN: 'tok' },
      resourceSpec: { cpuCores: 4, memoryGb: 8, diskGb: 20 },
    });

    await provider.create({
      accountId: 'acct-1',
      userId: 'user-1',
      name: 'session-default',
      envVars: { KORTIX_TOKEN: 'tok' },
    });

    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.cpuCount).toBe(4);
    expect(bodies[0]?.memoryMB).toBe(8192);
    expect(bodies[0]?.diskSizeMB).toBe(20480);

    expect(bodies[1]?.cpuCount).toBeUndefined();
    expect(bodies[1]?.memoryMB).toBeUndefined();
    expect(bodies[1]?.diskSizeMB).toBeUndefined();
    expect('cpuCount' in (bodies[1] ?? {})).toBe(false);
    expect('memoryMB' in (bodies[1] ?? {})).toBe(false);
    expect('diskSizeMB' in (bodies[1] ?? {})).toBe(false);
  });

  test('create() only injects env when CN_SANDBOX_ENV_INJECT is on and reports the outcome', async () => {
    const { config } = await import('../../config');
    const previous = config.CN_SANDBOX_ENV_INJECT;
    let created = 0;
    const execCalls: Array<{ externalId: string; command: string[]; timeoutMs: number }> = [];
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      ownershipMarker: async () => 'v2-owner-hash',
      fetch: (async () => {
        created += 1;
        return new Response(
          JSON.stringify({
            sandboxID: `sbx-env-${created}`,
            templateID: 'tpl-default-1',
            envdAccessToken: 'envd_tok_env',
          }),
          { status: 201 },
        );
      }) as unknown as typeof fetch,
    });
    provider.exec = async (externalId, command, opts) => {
      execCalls.push({ externalId, command, timeoutMs: opts.timeoutMs });
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    try {
      (config as { CN_SANDBOX_ENV_INJECT: boolean }).CN_SANDBOX_ENV_INJECT = true;
      const injected = await provider.create({
        accountId: 'acct-1',
        userId: 'user-1',
        name: 'session-env-on',
        envVars: { KORTIX_TOKEN: 'tok-env-on' },
      });
      expect(injected.metadata.cnE2bEnvInject).toBe('ok');
      expect(execCalls).toHaveLength(1);
      expect(execCalls[0]?.externalId).toBe('sbx-env-1');
      expect(execCalls[0]?.command[0]).toBe('bash');
      expect(execCalls[0]?.command.at(-1)).toContain("KORTIX_TOKEN='tok-env-on'");
      expect(execCalls[0]?.command.at(-1)).toContain('KORTIX_LLM_BASE_URL=');
      expect(execCalls[0]?.command.at(-1)).toContain('KORTIX_API_URL=');

      (config as { CN_SANDBOX_ENV_INJECT: boolean }).CN_SANDBOX_ENV_INJECT = false;
      const skipped = await provider.create({
        accountId: 'acct-1',
        userId: 'user-1',
        name: 'session-env-off',
        envVars: { KORTIX_TOKEN: 'tok-env-off' },
      });
      expect(skipped.metadata.cnE2bEnvInject).toBe('off');
      expect(execCalls).toHaveLength(1);
    } finally {
      (config as { CN_SANDBOX_ENV_INJECT: boolean }).CN_SANDBOX_ENV_INJECT = previous;
    }
  });
});

describe('CnE2bProvider App runtime exec', () => {
  function decodeConnectBody(body: BodyInit | null | undefined): Record<string, unknown> {
    return JSON.parse(
      new TextDecoder().decode((body as Uint8Array).subarray(5)),
    ) as Record<string, unknown>;
  }

  test('ensureAppRuntimeStarted starts appd without sudo and passes cached env through envd envs', async () => {
    const envdRequests: Array<Record<string, unknown>> = [];
    const startEvent = encodeFrame({ event: { start: { pid: 4242 } } });
    const failedExit = encodeFrame({ event: { end: { exitCode: 1, exited: true } } });
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      ownershipMarker: async () => 'v2-owner-hash',
      loadSandboxMetadata: async () => null,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith('/sandboxes')) {
          return new Response(
            JSON.stringify({
              sandboxID: 'sbx-app-runtime',
              templateID: 'kortix-appimg-test-1',
              envdAccessToken: 'envd_app_tok',
              trafficAccessToken: 'traffic_app_tok',
            }),
            { status: 201 },
          );
        }
        const request = decodeConnectBody(init?.body);
        envdRequests.push(request);
        const process = request.process as { cmd?: string } | undefined;
        return new Response(
          process?.cmd === '/kortix/bin/kortix-appd' ? startEvent : failedExit,
          { status: 200, headers: { 'content-type': 'application/connect+json' } },
        );
      }) as typeof fetch,
    });

    const appEnv = {
      KORTIX_APPD_TOKEN: 'appd_token_with_at_least_32_characters_123',
      KORTIX_APP_SPEC: JSON.stringify({ target_port: 3000 }),
      DATABASE_URL: 'postgres://synthetic',
    };
    await provider.create({
      accountId: 'acct-1',
      userId: 'user-1',
      name: 'app-runtime',
      snapshot: 'kortix-appimg-test-1',
      workloadType: 'app',
      envVars: appEnv,
    });

    await provider.ensureAppRuntimeStarted('sbx-app-runtime');

    expect(envdRequests).toHaveLength(2);
    const health = envdRequests[0]?.process as {
      cmd: string;
      args: string[];
      envs?: Record<string, string>;
    };
    expect(health.cmd).toBe('/bin/sh');
    expect(health.envs).toBeUndefined();

    const launch = envdRequests[1]?.process as {
      cmd: string;
      args: string[];
      envs?: Record<string, string>;
    };
    expect(launch.cmd).toBe('/kortix/bin/kortix-appd');
    expect(launch.args).toEqual(['--daemon']);
    expect(launch.envs).toMatchObject(appEnv);
    expect(launch.envs?.KORTIX_SANDBOX_PROVIDER).toBe('cn-e2b');
    expect(launch.envs?.KORTIX_WORKLOAD_TYPE).toBe('app');

    for (const request of envdRequests) {
      const process = request.process as { cmd: string; args: string[] };
      expect(process.cmd).not.toBe('sudo');
      expect(process.args).not.toContain('sudo');
    }
  });

  test('ensureAppRuntimeStarted supplies the App env after an API restart cleared the cache', async () => {
    const envdRequests: Array<Record<string, unknown>> = [];
    const startEvent = encodeFrame({ event: { start: { pid: 5151 } } });
    const failedExit = encodeFrame({ event: { end: { exitCode: 1, exited: true } } });
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      ownershipMarker: async () => 'v2-owner-hash',
      loadSandboxMetadata: async () => null,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).includes('/sandboxes/sbx-app-restart')) {
          return new Response(
            JSON.stringify({
              sandboxID: 'sbx-app-restart',
              templateID: 'kortix-appimg-test-1',
              domain: 'cn-hangzhou.sandbox.aliyuncs.com',
              envdAccessToken: 'envd_restart_tok',
              trafficAccessToken: 'traffic_restart_tok',
            }),
            { status: 200 },
          );
        }
        if (String(url).endsWith('/sandboxes')) throw new Error('unexpected create');
        const request = decodeConnectBody(init?.body);
        envdRequests.push(request);
        const process = request.process as { cmd?: string } | undefined;
        return new Response(
          process?.cmd === '/kortix/bin/kortix-appd' ? startEvent : failedExit,
          { status: 200, headers: { 'content-type': 'application/connect+json' } },
        );
      }) as typeof fetch,
    });

    const restoredEnv = {
      KORTIX_APPD_TOKEN: 'appd_token_with_at_least_32_characters_restart',
      KORTIX_APP_SPEC: JSON.stringify({ target_port: 3000 }),
      DATABASE_URL: 'postgres://synthetic',
    };
    await provider.ensureAppRuntimeStarted('sbx-app-restart', { envVars: restoredEnv });

    expect(envdRequests).toHaveLength(2);
    const launch = envdRequests[1]?.process as {
      cmd: string;
      args: string[];
      envs?: Record<string, string>;
    };
    expect(launch.cmd).toBe('/kortix/bin/kortix-appd');
    expect(launch.args).toEqual(['--daemon']);
    expect(launch.envs).toMatchObject(restoredEnv);
    expect(launch.envs?.KORTIX_WORKLOAD_TYPE).toBe('app');
    expect(launch.envs?.KORTIX_SANDBOX_PROVIDER).toBe('cn-e2b');
    expect(launch.envs?.KORTIX_API_URL).toContain('/v1');
  });

  test('session exec keeps sudo -n after workload caching', async () => {
    const envdRequests: Array<Record<string, unknown>> = [];
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      ownershipMarker: async () => 'v2-owner-hash',
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith('/sandboxes')) {
          return new Response(
            JSON.stringify({
              sandboxID: 'sbx-session-sudo',
              templateID: 'tpl-default-1',
              envdAccessToken: 'envd_sess_tok',
              trafficAccessToken: 'traffic_sess_tok',
            }),
            { status: 201 },
          );
        }
        envdRequests.push(decodeConnectBody(init?.body));
        return new Response(
          encodeFrame({ event: { end: { exitCode: 0, exited: true } } }),
          { status: 200, headers: { 'content-type': 'application/connect+json' } },
        );
      }) as typeof fetch,
    });

    await provider.create({
      accountId: 'acct-1',
      userId: 'user-1',
      name: 'session-runtime',
      envVars: { KORTIX_TOKEN: 'tok' },
    });
    await provider.exec('sbx-session-sudo', ['true'], { timeoutMs: 1_000 });

    const process = envdRequests[0]?.process as { cmd: string; args: string[] };
    expect(process.cmd).toBe('sudo');
    expect(process.args).toEqual(['-n', '--', 'true']);
  });

  test('create() does not run the session entrypoint injection for App workloads', async () => {
    const { config } = await import('../../config');
    const previous = config.CN_SANDBOX_ENV_INJECT;
    const execCalls: string[][] = [];
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      ownershipMarker: async () => 'v2-owner-hash',
      fetch: (async () =>
        new Response(
          JSON.stringify({
            sandboxID: 'sbx-app-no-inject',
            templateID: 'kortix-appimg-test-1',
            envdAccessToken: 'envd_app_tok',
          }),
          { status: 201 },
        )) as unknown as typeof fetch,
    });
    provider.exec = async (_externalId, command) => {
      execCalls.push(command);
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    try {
      (config as { CN_SANDBOX_ENV_INJECT: boolean }).CN_SANDBOX_ENV_INJECT = true;
      const result = await provider.create({
        accountId: 'acct-1',
        userId: 'user-1',
        name: 'app-no-inject',
        snapshot: 'kortix-appimg-test-1',
        workloadType: 'app',
        envVars: { KORTIX_APPD_TOKEN: 'appd_token_with_at_least_32_characters_123' },
      });
      expect(result.metadata.cnE2bEnvInject).toBe('off');
      expect(execCalls).toHaveLength(0);
    } finally {
      (config as { CN_SANDBOX_ENV_INJECT: boolean }).CN_SANDBOX_ENV_INJECT = previous;
    }
  });

  test('envd errors redact cached App environment values', async () => {
    const secret = 'appd_secret_value_that_must_not_leak_12345';
    let envdCalls = 0;
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      ownershipMarker: async () => 'v2-owner-hash',
      fetch: (async (url: string | URL | Request) => {
        if (String(url).endsWith('/sandboxes')) {
          return new Response(
            JSON.stringify({
              sandboxID: 'sbx-app-redact',
              templateID: 'kortix-appimg-test-1',
              envdAccessToken: 'envd_app_tok',
              trafficAccessToken: 'traffic_redact_tok',
            }),
            { status: 201 },
          );
        }
        envdCalls += 1;
        if (envdCalls === 1) {
          return new Response(
            encodeFrame({ event: { end: { exitCode: 1, exited: true } } }),
            { status: 200, headers: { 'content-type': 'application/connect+json' } },
          );
        }
        return new Response(`envd rejected ${secret}`, { status: 500 });
      }) as typeof fetch,
    });

    await provider.create({
      accountId: 'acct-1',
      userId: 'user-1',
      name: 'app-redact',
      snapshot: 'kortix-appimg-test-1',
      workloadType: 'app',
      envVars: { KORTIX_APPD_TOKEN: secret },
    });

    let message = '';
    try {
      await provider.ensureAppRuntimeStarted('sbx-app-redact');
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('[REDACTED]');
    expect(message).not.toContain(secret);
  });
});
