import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../../config';
import { getSandboxProvider } from './index';
import {
  CN_E2B_GEN2_READY_CMD,
  CN_E2B_GEN2_START_CMD,
  CnE2bSnapshotAdapter,
  dockerBuildxPushArgs,
} from './cn-e2b';
import { AliyunSandboxOpenApiClient } from './cn-e2b-aliyun-openapi';

describe('cnE2bProvider snapshot adapter', () => {
  test('registers cn-e2b in getSandboxProvider()', () => {
    const registered = getSandboxProvider('cn-e2b');
    expect(registered.id).toBe('cn-e2b');
  });

  test('adopts active prebuilt CN_SANDBOX_TEMPLATE for shared builds without ACR build', async () => {
    const prevKey = config.CN_SANDBOX_API_KEY;
    const prevTpl = config.CN_SANDBOX_TEMPLATE;
    (config as { CN_SANDBOX_API_KEY: string }).CN_SANDBOX_API_KEY = 'e2b_key';
    (config as { CN_SANDBOX_TEMPLATE: string }).CN_SANDBOX_TEMPLATE = 'prebuilt-tpl-id';
    try {
      const adapter = new CnE2bSnapshotAdapter({
        openApiClient: {
          isConfigured: () => false,
          getTemplate: async (id: string) =>
            id === 'prebuilt-tpl-id'
              ? { templateId: 'prebuilt-tpl-id', name: 'prebuilt-tpl', status: 'ready' }
              : null,
        } as unknown as AliyunSandboxOpenApiClient,
      });

      const res = await adapter.buildSnapshot({
        snapshotName: 'kortix-default-hash1',
        image: 'ubuntu:24.04',
        spec: {},
        slug: 'default',
        isShared: true,
      });
      expect(res).toEqual({ externalTemplateId: 'prebuilt-tpl-id' });
      expect(await adapter.getSnapshotState('prebuilt-tpl-id')).toBe('active');
    } finally {
      (config as { CN_SANDBOX_API_KEY: string }).CN_SANDBOX_API_KEY = prevKey;
      (config as { CN_SANDBOX_TEMPLATE: string }).CN_SANDBOX_TEMPLATE = prevTpl;
    }
  });

  test('buildSnapshot stages mirrored Dockerfile, pushes ACR image, creates Gen-2 template, and heartbeats until ready', async () => {
    const prevReg = config.CN_SANDBOX_ACR_REGISTRY;
    const prevNs = config.CN_SANDBOX_ACR_NAMESPACE;
    const prevMirror = config.CN_SANDBOX_DOCKER_MIRROR;
    const prevTpl = config.CN_SANDBOX_TEMPLATE;
    (config as { CN_SANDBOX_ACR_REGISTRY: string }).CN_SANDBOX_ACR_REGISTRY = 'reg.cn-hangzhou.cr.aliyuncs.com';
    (config as { CN_SANDBOX_ACR_NAMESPACE: string }).CN_SANDBOX_ACR_NAMESPACE = 'kortix';
    (config as { CN_SANDBOX_DOCKER_MIRROR: string }).CN_SANDBOX_DOCKER_MIRROR = 'docker.m.daocloud.io';
    (config as { CN_SANDBOX_TEMPLATE: string }).CN_SANDBOX_TEMPLATE = '';

    let stagedDockerfile = '';
    let heartbeats = 0;
    let pollCount = 0;
    const createInputs: Array<Record<string, unknown>> = [];

    try {
      const tmp = mkdtempSync(join(tmpdir(), 'cn-e2b-snap-test-'));
      const dockerfilePath = join(tmp, 'Dockerfile');
      writeFileSync(
        dockerfilePath,
        'FROM ubuntu:24.04\nENV DEBIAN_FRONTEND=noninteractive\nRUN apt-get update && apt-get install -y curl\n',
      );

      try {
        const adapter = new CnE2bSnapshotAdapter({
          pollIntervalMs: 1,
          buildDeadlineMs: 2_000,
          stageBuildContext: async (opts) => {
            expect(opts.snapshotName).toBe('kortix-tpl-test');
            return {
              contextDir: tmp,
              composedPath: dockerfilePath,
              dockerfileName: 'Dockerfile',
              runtimeAssetDigest: '0'.repeat(64),
            };
          },
          runContainerBuildAndPush: async (opts) => {
            stagedDockerfile = await readFile(opts.dockerfilePath, 'utf8');
            expect(opts.imageUri).toBe('reg.cn-hangzhou.cr.aliyuncs.com/kortix/kortix-tpl-test:latest');
            expect(opts.dockerMirror).toBe('docker.m.daocloud.io');
          },
          openApiClient: {
            isConfigured: () => true,
            createTemplate: async (input: unknown) => {
              createInputs.push(input as unknown as Record<string, unknown>);
              return { templateId: 'tpl-new-1', status: 'building' };
            },
            getTemplate: async () => {
              pollCount += 1;
              return {
                templateId: 'tpl-new-1',
                name: 'kortix-tpl-test',
                status: pollCount >= 2 ? 'ready' : 'building',
              };
            },
            listTemplates: async () => [],
            deleteTemplate: async () => {},
          } as unknown as AliyunSandboxOpenApiClient,
        });

        const res = await adapter.buildSnapshot(
          {
            snapshotName: 'kortix-tpl-test',
            image: 'ubuntu:24.04',
            spec: { cpu: 2, memoryGb: 4, diskGb: 20 },
            slug: 'custom',
          },
          {
            heartbeat: async () => {
              heartbeats += 1;
            },
          },
        );

        expect(res).toEqual({ externalTemplateId: 'tpl-new-1' });
        expect(heartbeats).toBeGreaterThanOrEqual(2);
        expect(stagedDockerfile).toContain('FROM docker.m.daocloud.io/library/ubuntu:24.04');
        expect(stagedDockerfile).toContain('mirrors.aliyun.com');
        expect(stagedDockerfile).toContain('https://registry.npmmirror.com');
        expect(createInputs[0]?.startCmd).toBe(
          'if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/kortix-entrypoint --cn-e2b-background; else sudo -n -E /usr/local/bin/kortix-entrypoint --cn-e2b-background; fi',
        );
        expect(createInputs[0]?.startCmd).toBe(CN_E2B_GEN2_START_CMD);
        expect(createInputs[0]?.readyCmd).toBe(CN_E2B_GEN2_READY_CMD);
        expect(createInputs[0]?.cpu).toBe(4);
        expect(createInputs[0]?.memoryMb).toBe(8192);
        expect(createInputs[0]?.diskSizeMb).toBe(20480);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    } finally {
      (config as { CN_SANDBOX_ACR_REGISTRY: string }).CN_SANDBOX_ACR_REGISTRY = prevReg;
      (config as { CN_SANDBOX_ACR_NAMESPACE: string }).CN_SANDBOX_ACR_NAMESPACE = prevNs;
      (config as { CN_SANDBOX_DOCKER_MIRROR: string }).CN_SANDBOX_DOCKER_MIRROR = prevMirror;
      (config as { CN_SANDBOX_TEMPLATE: string }).CN_SANDBOX_TEMPLATE = prevTpl;
    }
  });

  test('docker buildx push arguments disable attestations rejected by ACR Personal', () => {
    const args = dockerBuildxPushArgs({
      contextDir: '/ctx',
      dockerfilePath: '/ctx/Dockerfile',
      imageUri: 'reg.cn-hangzhou.cr.aliyuncs.com/team/app:latest',
      dockerMirror: 'docker.m.daocloud.io',
    });
    expect(args).toContain('--provenance=false');
    expect(args).toContain('--sbom=false');
    expect(args).toContain('--push');
  });

  test('builds an App snapshot through the E2B data plane when Aliyun OpenAPI credentials are absent', async () => {
    const prevReg = config.CN_SANDBOX_ACR_REGISTRY;
    const prevNs = config.CN_SANDBOX_ACR_NAMESPACE;
    const prevUser = config.CN_SANDBOX_ACR_USERNAME;
    const prevPass = config.CN_SANDBOX_ACR_PASSWORD;
    const prevCpu = config.CN_SANDBOX_DEFAULT_CPU;
    const prevMem = config.CN_SANDBOX_DEFAULT_MEMORY_GB;
    (config as { CN_SANDBOX_ACR_REGISTRY: string }).CN_SANDBOX_ACR_REGISTRY =
      'reg.cn-hangzhou.cr.aliyuncs.com';
    (config as { CN_SANDBOX_ACR_NAMESPACE: string }).CN_SANDBOX_ACR_NAMESPACE = 'team';
    (config as { CN_SANDBOX_ACR_USERNAME: string }).CN_SANDBOX_ACR_USERNAME = 'acr-user';
    (config as { CN_SANDBOX_ACR_PASSWORD: string }).CN_SANDBOX_ACR_PASSWORD = 'acr-secret';
    (config as { CN_SANDBOX_DEFAULT_CPU: number }).CN_SANDBOX_DEFAULT_CPU = 4;
    (config as { CN_SANDBOX_DEFAULT_MEMORY_GB: number }).CN_SANDBOX_DEFAULT_MEMORY_GB = 8;
    try {
      const calls: Array<{ url: string; method: string; body?: unknown; apiKeyOk: boolean }> = [];
      let statusPolls = 0;
      const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({
          url,
          method: init?.method ?? 'GET',
          body,
          apiKeyOk: headers.get('X-API-Key') === 'e2b_key',
        });
        if (url === 'https://api.test/v3/templates' && init?.method === 'POST') {
          return new Response(JSON.stringify({ templateID: 'tpl-app-1', buildID: 'build-app-1' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (
          url === 'https://api.test/v2/templates/tpl-app-1/builds/build-app-1' &&
          init?.method === 'POST'
        ) {
          return new Response('', { status: 202 });
        }
        if (url === 'https://api.test/templates/tpl-app-1/builds/build-app-1/status') {
          statusPolls += 1;
          return new Response(
            JSON.stringify({ status: statusPolls === 1 ? 'building' : 'ready' }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
        return new Response('unexpected request', { status: 500 });
      }) as typeof fetch;

      const client = new AliyunSandboxOpenApiClient({
        accessKeyId: '',
        accessKeySecret: '',
        teamId: '',
        dataPlaneApiUrl: 'https://api.test',
        dataPlaneApiKey: 'e2b_key',
        fetch: fakeFetch,
      });
      expect(client.isConfigured()).toBe(false);
      expect(client.isDataPlaneConfigured()).toBe(true);

      let heartbeats = 0;
      let pushedUri = '';
      const adapter = new CnE2bSnapshotAdapter({
        openApiClient: client,
        pollIntervalMs: 1,
        buildDeadlineMs: 2_000,
        stageBuildContext: async () => {
          const tmp = mkdtempSync(join(tmpdir(), 'cn-e2b-app-test-'));
          const dockerfilePath = join(tmp, 'Dockerfile');
          writeFileSync(dockerfilePath, 'FROM node:24\n');
          return { contextDir: tmp, composedPath: dockerfilePath, dockerfileName: 'Dockerfile' };
        },
        runContainerBuildAndPush: async (opts) => {
          pushedUri = opts.imageUri;
        },
      });

      const res = await adapter.buildSnapshot(
        {
          snapshotName: 'kortix-appimg-dev-abc123',
          userDockerfile: 'FROM node:24',
          spec: { cpu: 2, memoryGb: 4, diskGb: 20 },
          slug: 'novapulse-ops',
          runtimeProfile: 'app',
          appContext: { runtimeSpec: { command: ['node', 'server.js'] } },
        },
        {
          heartbeat: async () => {
            heartbeats += 1;
          },
        },
      );

      expect(res).toEqual({ externalTemplateId: 'tpl-app-1' });
      expect(pushedUri).toBe(
        'reg.cn-hangzhou.cr.aliyuncs.com/team/kortix-appimg-dev-abc123:latest',
      );
      expect(heartbeats).toBeGreaterThanOrEqual(2);
      expect(calls.every((c) => c.apiKeyOk)).toBe(true);
      expect(calls[0]).toMatchObject({
        url: 'https://api.test/v3/templates',
        method: 'POST',
        body: {
          name: 'kortix-appimg-dev-abc123',
          alias: 'kortix-appimg-dev-abc123',
          cpuCount: 4,
          memoryMB: 8192,
        },
      });
      expect(calls[1]).toMatchObject({
        url: 'https://api.test/v2/templates/tpl-app-1/builds/build-app-1',
        method: 'POST',
        body: {
          fromImage: 'reg.cn-hangzhou.cr.aliyuncs.com/team/kortix-appimg-dev-abc123:latest',
          fromImageRegistry: { type: 'registry', username: 'acr-user', password: 'acr-secret' },
        },
      });
      expect(calls.some((c) => c.url.endsWith('/builds/build-app-1/status'))).toBe(true);
    } finally {
      (config as { CN_SANDBOX_ACR_REGISTRY: string }).CN_SANDBOX_ACR_REGISTRY = prevReg;
      (config as { CN_SANDBOX_ACR_NAMESPACE: string }).CN_SANDBOX_ACR_NAMESPACE = prevNs;
      (config as { CN_SANDBOX_ACR_USERNAME: string }).CN_SANDBOX_ACR_USERNAME = prevUser;
      (config as { CN_SANDBOX_ACR_PASSWORD: string }).CN_SANDBOX_ACR_PASSWORD = prevPass;
      (config as { CN_SANDBOX_DEFAULT_CPU: number }).CN_SANDBOX_DEFAULT_CPU = prevCpu;
      (config as { CN_SANDBOX_DEFAULT_MEMORY_GB: number }).CN_SANDBOX_DEFAULT_MEMORY_GB = prevMem;
    }
  });

  test('reports a failed App template build reason from the data plane', async () => {
    const prevReg = config.CN_SANDBOX_ACR_REGISTRY;
    const prevNs = config.CN_SANDBOX_ACR_NAMESPACE;
    (config as { CN_SANDBOX_ACR_REGISTRY: string }).CN_SANDBOX_ACR_REGISTRY =
      'reg.cn-hangzhou.cr.aliyuncs.com';
    (config as { CN_SANDBOX_ACR_NAMESPACE: string }).CN_SANDBOX_ACR_NAMESPACE = 'team';
    try {
      const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === 'https://api.test/v3/templates' && init?.method === 'POST') {
          return new Response(JSON.stringify({ templateID: 'tpl-bad', buildID: 'build-bad' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (
          url === 'https://api.test/v2/templates/tpl-bad/builds/build-bad' &&
          init?.method === 'POST'
        ) {
          return new Response('', { status: 202 });
        }
        if (url === 'https://api.test/templates/tpl-bad/builds/build-bad/status') {
          return new Response(
            JSON.stringify({ status: 'error', reason: { message: 'image pull denied' } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('unexpected request', { status: 500 });
      }) as typeof fetch;
      const client = new AliyunSandboxOpenApiClient({
        accessKeyId: '',
        accessKeySecret: '',
        teamId: '',
        dataPlaneApiUrl: 'https://api.test',
        dataPlaneApiKey: 'e2b_key',
        fetch: fakeFetch,
      });
      const adapter = new CnE2bSnapshotAdapter({
        openApiClient: client,
        pollIntervalMs: 1,
        buildDeadlineMs: 2_000,
        stageBuildContext: async () => {
          const tmp = mkdtempSync(join(tmpdir(), 'cn-e2b-app-bad-'));
          const dockerfilePath = join(tmp, 'Dockerfile');
          writeFileSync(dockerfilePath, 'FROM node:24\n');
          return { contextDir: tmp, composedPath: dockerfilePath, dockerfileName: 'Dockerfile' };
        },
        runContainerBuildAndPush: async () => {},
      });

      await expect(
        adapter.buildSnapshot({
          snapshotName: 'kortix-appimg-dev-bad',
          userDockerfile: 'FROM node:24',
          spec: {},
          slug: 'novapulse-ops',
          runtimeProfile: 'app',
          appContext: { runtimeSpec: {} },
        }),
      ).rejects.toThrow('build failed: image pull denied');
    } finally {
      (config as { CN_SANDBOX_ACR_REGISTRY: string }).CN_SANDBOX_ACR_REGISTRY = prevReg;
      (config as { CN_SANDBOX_ACR_NAMESPACE: string }).CN_SANDBOX_ACR_NAMESPACE = prevNs;
    }
  });

  test('prefers the data plane for App snapshots when Aliyun OpenAPI is also configured', async () => {
    const calls: string[] = [];
    const prevReg = config.CN_SANDBOX_ACR_REGISTRY;
    const prevNs = config.CN_SANDBOX_ACR_NAMESPACE;
    (config as { CN_SANDBOX_ACR_REGISTRY: string }).CN_SANDBOX_ACR_REGISTRY =
      'reg.cn-hangzhou.cr.aliyuncs.com';
    (config as { CN_SANDBOX_ACR_NAMESPACE: string }).CN_SANDBOX_ACR_NAMESPACE = 'team';
    const tmp = mkdtempSync(join(tmpdir(), 'cn-e2b-app-prefer-data-plane-'));
    const dockerfilePath = join(tmp, 'Dockerfile');
    writeFileSync(dockerfilePath, 'FROM node:24\n');
    try {
      const adapter = new CnE2bSnapshotAdapter({
        openApiClient: {
          isConfigured: () => true,
          isDataPlaneConfigured: () => true,
          getTemplate: async () => null,
          createTemplate: async () => {
            calls.push('openapi');
            return { templateId: 'tpl-wrong', status: 'building' };
          },
          createTemplateFromImageBuild: async () => {
            calls.push('data-plane');
            return { templateId: 'tpl-app-2', buildId: 'build-app-2' };
          },
          getTemplateBuildStatus: async () => ({ status: 'ready' }),
        } as unknown as AliyunSandboxOpenApiClient,
        stageBuildContext: async () => ({
          contextDir: tmp,
          composedPath: dockerfilePath,
          dockerfileName: 'Dockerfile',
        }),
        runContainerBuildAndPush: async () => {},
        pollIntervalMs: 1,
        buildDeadlineMs: 2_000,
      });

      const res = await adapter.buildSnapshot({
        snapshotName: 'kortix-appimg-dev-prefer-data-plane',
        userDockerfile: 'FROM node:24',
        spec: {},
        slug: 'novapulse-ops',
        runtimeProfile: 'app',
        appContext: { runtimeSpec: {} },
      });
      expect(res).toEqual({ externalTemplateId: 'tpl-app-2' });
      expect(calls).toEqual(['data-plane']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      (config as { CN_SANDBOX_ACR_REGISTRY: string }).CN_SANDBOX_ACR_REGISTRY = prevReg;
      (config as { CN_SANDBOX_ACR_NAMESPACE: string }).CN_SANDBOX_ACR_NAMESPACE = prevNs;
    }
  });

  test('deletes a data-plane template by resolving its alias after a 404', async () => {
    const calls: string[] = [];
    const client = new AliyunSandboxOpenApiClient({
      accessKeyId: '',
      accessKeySecret: '',
      teamId: '',
      dataPlaneApiUrl: 'https://api.test',
      dataPlaneApiKey: 'e2b_key',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${url}`);
        if (method === 'DELETE' && url === 'https://api.test/templates/kortix-appimg-dev-alias') {
          return new Response('not found', { status: 404 });
        }
        if (method === 'GET' && url === 'https://api.test/templates') {
          return new Response(
            JSON.stringify([
              {
                templateID: 'tpl-alias-1',
                name: 'kortix-appimg-dev-alias',
                aliases: ['kortix-appimg-dev-alias'],
                status: 'ready',
              },
            ]),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (method === 'DELETE' && url === 'https://api.test/templates/tpl-alias-1') {
          return new Response('', { status: 204 });
        }
        return new Response('unexpected request', { status: 500 });
      }) as typeof fetch,
    });
    const adapter = new CnE2bSnapshotAdapter({ openApiClient: client });

    await adapter.deleteSnapshot('kortix-appimg-dev-alias');
    expect(calls).toEqual([
      'DELETE https://api.test/templates/kortix-appimg-dev-alias',
      'GET https://api.test/templates',
      'DELETE https://api.test/templates/tpl-alias-1',
    ]);
  });

  test('names both cn-e2b configuration options when no snapshot build path is configured', async () => {
    const adapter = new CnE2bSnapshotAdapter({
      openApiClient: {
        isConfigured: () => false,
        isDataPlaneConfigured: () => false,
        getTemplate: async () => null,
      } as unknown as AliyunSandboxOpenApiClient,
    });

    await expect(
      adapter.buildSnapshot({
        snapshotName: 'kortix-appimg-dev-missing',
        userDockerfile: 'FROM node:24',
        spec: {},
        slug: 'novapulse-ops',
        runtimeProfile: 'app',
        appContext: { runtimeSpec: {} },
      }),
    ).rejects.toThrow('CN_SANDBOX_API_KEY');
  });
});
