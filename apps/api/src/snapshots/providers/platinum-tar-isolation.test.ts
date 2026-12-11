import { afterEach, expect, mock, test } from 'bun:test';
import { access, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as staging from '../build-context';
import * as stagingTar from '../staging-tar';
import { runTmpReaperSweep } from '../tmp-reaper';

function setTestEnv(name: string, value: string): void {
  if (!process.env[name] || process.env[name]?.startsWith('encrypted:')) {
    process.env[name] = value;
  }
}

setTestEnv('DATABASE_URL', 'postgres://postgres:postgres@127.0.0.1:54322/postgres');
setTestEnv('SUPABASE_URL', 'http://127.0.0.1:54321');
setTestEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role');
setTestEnv('API_KEY_SECRET', 'test-api-key-secret');
setTestEnv('TUNNEL_SIGNING_SECRET', 'test-tunnel-signing-secret');
setTestEnv('ALLOWED_SANDBOX_PROVIDERS', 'platinum');
setTestEnv('KORTIX_URL', 'https://api.example.test');
setTestEnv('FRONTEND_URL', 'http://localhost:3000');
setTestEnv('INTERNAL_KORTIX_ENV', 'dev');

const stagedDirs: string[] = [];
const tarPaths: string[] = [];
const extraTmpRoots: string[] = [];
const originalTmpdir = process.env.TMPDIR;

mock.module('../build-context', () => ({
  ...staging,
  stageRuntimeBuildContext: async () => {
    const contextDir = await mkdtemp(join(tmpdir(), 'kortix-snap-iso-'));
    stagedDirs.push(contextDir);
    return {
      contextDir,
      composedPath: join(contextDir, 'Dockerfile'),
      dockerfileName: 'Dockerfile',
    };
  },
}));

mock.module('../staging-tar', () => ({
  ...stagingTar,
  tarBuildContext: async (_contextDir: string, tarPath: string) => {
    tarPaths.push(tarPath);
    await writeFile(tarPath, `archive:${tarPath}`);
  },
}));

const { PlatinumAdapter } = await import('./platinum');
const originalFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = originalFetch;
  if (originalTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = originalTmpdir;
  for (const dir of stagedDirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {});
  for (const tar of tarPaths.splice(0)) await rm(tar, { force: true }).catch(() => {});
  for (const root of extraTmpRoots.splice(0)) await rm(root, { recursive: true, force: true }).catch(() => {});
});

test('concurrent buildSnapshot calls for the same snapshotName use isolated tar paths', async () => {
  let uploadCount = 0;
  let releaseSecondUpload!: () => void;
  const secondUploadGate = new Promise<void>((resolve) => {
    releaseSecondUpload = resolve;
  });
  let firstUploadDone!: () => void;
  const firstUploadFinished = new Promise<void>((resolve) => {
    firstUploadDone = resolve;
  });

  const uploadedBodies: string[] = [];

  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    const idx = ++uploadCount;
    if (idx === 2) {
      await firstUploadFinished;
      await secondUploadGate;
    }
    const body = init?.body as Blob;
    uploadedBodies.push(await body.text());
    return new Response('', { status: 200 });
  }) as unknown as typeof fetch;

  let templateSeq = 0;
  const adapter = new PlatinumAdapter({
    isConfigured: () => true,
    async json<T>(path: string): Promise<T> {
      if (path.endsWith('/presign')) {
        return Response.json({
          upload_url: 'https://upload.example.test/put',
          context_s3_key: `ctx-${templateSeq}`,
        }).json();
      }
      if (path.endsWith('/from-build')) {
        templateSeq += 1;
        return Response.json({ id: `tpl-${templateSeq}` }).json();
      }
      return Response.json({ id: 'tpl-1', name: 'same-snapshot', state: 'ready' }).json();
    },
  });

  const opts = {
    snapshotName: 'same-snapshot',
    userDockerfile: 'FROM ubuntu:24.04\n',
    spec: { cpu: 2, memoryGb: 4, diskGb: 20 },
    slug: 'mykortix',
    isShared: true,
    runtimeProfile: 'mykortix' as const,
  };

  const firstPromise = adapter.buildSnapshot(opts).then((res) => {
    firstUploadDone();
    return res;
  });
  const secondPromise = adapter.buildSnapshot(opts);

  const firstResult = await firstPromise;
  // First build finished and deleted its own tarPath; the second tarPath must still exist to upload.
  await expect(access(tarPaths[1]!)).resolves.toBeNull();
  releaseSecondUpload();
  const secondResult = await secondPromise;

  expect(firstResult).toEqual({ externalTemplateId: 'tpl-1' });
  expect(secondResult).toEqual({ externalTemplateId: 'tpl-2' });
  expect(tarPaths.length).toBe(2);
  expect(tarPaths[0]).not.toBe(tarPaths[1]);
  expect(uploadedBodies).toEqual([`archive:${tarPaths[0]}`, `archive:${tarPaths[1]}`]);
});

test('BUG-02 repro: buildSnapshot protects contextDir and tarPath from tmp-reaper across upload retries and cleans up only in finally', async () => {
  const isolatedTmp = await mkdtemp(join(tmpdir(), 'ptx-build-reaper-'));
  extraTmpRoots.push(isolatedTmp);
  process.env.TMPDIR = isolatedTmp;

  let putAttempts = 0;
  let uploadedText = '';
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    putAttempts += 1;
    if (putAttempts <= 2) {
      if (putAttempts === 2) {
        const staleAt = new Date(Date.now() - 35 * 60 * 1000);
        await utimes(stagedDirs[0]!, staleAt, staleAt);
        await utimes(tarPaths[0]!, staleAt, staleAt);
        await runTmpReaperSweep();
      }
      const err = new Error('The operation timed out.');
      err.name = 'TimeoutError';
      throw err;
    }
    uploadedText = await (init?.body as Blob).text();
    return new Response('', { status: 200 });
  }) as unknown as typeof fetch;

  const adapter = new PlatinumAdapter(
    {
      isConfigured: () => true,
      async json<T>(path: string): Promise<T> {
        if (path.endsWith('/presign')) {
          return Response.json({
            upload_url: `https://upload.example.test/put-${putAttempts + 1}`,
            context_s3_key: `ctx-${putAttempts + 1}`,
          }).json();
        }
        if (path.endsWith('/from-build')) {
          return Response.json({ id: 'tpl-after-retry' }).json();
        }
        return Response.json({ id: 'tpl-after-retry', name: 'kortix-default-synthetic', state: 'ready' }).json();
      },
    },
    1,
  );

  const result = await adapter.buildSnapshot({
    snapshotName: 'kortix-default-synthetic',
    userDockerfile: 'FROM ubuntu:24.04\n',
    spec: { cpu: 2, memoryGb: 4, diskGb: 20 },
    slug: 'default',
    isShared: true,
  });

  expect(result).toEqual({ externalTemplateId: 'tpl-after-retry' });
  expect(putAttempts).toBe(3);
  expect(uploadedText).toBe(`archive:${tarPaths[0]}`);
  // Cleanup runs in finally after all attempts complete.
  await expect(access(stagedDirs[0]!)).rejects.toThrow();
  await expect(access(tarPaths[0]!)).rejects.toThrow();
}, 20_000);

test('BUG-02 repro: buildSnapshot does not multiply an exhausted 3/3 upload timeout into 3x3=9 full upload loops', async () => {
  let putAttempts = 0;
  let stageCount = 0;
  globalThis.fetch = (async () => {
    putAttempts += 1;
    const err = new Error('The operation timed out.');
    err.name = 'TimeoutError';
    throw err;
  }) as unknown as typeof fetch;

  const adapter = new PlatinumAdapter(
    {
      isConfigured: () => true,
      async json<T>(path: string): Promise<T> {
        if (path.endsWith('/presign')) {
          stageCount = tarPaths.length;
          return Response.json({
            upload_url: 'https://upload.example.test/put',
            context_s3_key: 'ctx-timeout',
          }).json();
        }
        throw new Error(`unexpected call ${path}`);
      },
    },
    1,
  );

  await expect(
    adapter.buildSnapshot({
      snapshotName: 'kortix-default-timeout',
      userDockerfile: 'FROM ubuntu:24.04\n',
      spec: { cpu: 2, memoryGb: 4, diskGb: 20 },
      slug: 'default',
      isShared: true,
    }),
  ).rejects.toThrow(/build-context upload failed after 3\/3 attempt\(s\)/);

  // Exhausted upload retries (3/3) fail directly instead of re-staging 2 more times (9 uploads).
  expect(putAttempts).toBe(3);
  expect(stageCount).toBe(1);
  await expect(access(tarPaths[0]!)).rejects.toThrow();
}, 25_000);
