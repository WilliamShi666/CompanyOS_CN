import { afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { access, mkdtemp, rm, stat, utimes } from 'node:fs/promises';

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

const { uploadWithRetry } = await import('./platinum');
const { uploadAttemptTimeoutMs, uploadMinTimeoutMs } = await import('./platinum-upload');
const { runTmpReaperSweep } = await import('../tmp-reaper');

const originalFetch = globalThis.fetch;
const originalTmpdir = process.env.TMPDIR;
const created: string[] = [];

afterEach(async () => {
  globalThis.fetch = originalFetch;
  if (originalTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = originalTmpdir;
  for (const p of created.splice(0)) await rm(p, { recursive: true, force: true }).catch(() => {});
});

async function tinyTar(): Promise<string> {
  const path = join(tmpdir(), `ptx-upload-${crypto.randomUUID()}.tar.gz`);
  await Bun.write(path, new Uint8Array(1024));
  created.push(path);
  return path;
}

describe('platinum uploadWithRetry — large-context resilience', () => {
  test('a transient S3 failure RE-PRESIGNS for a fresh URL + key, not the stale one', async () => {
    const tarPath = await tinyTar();
    let presignCalls = 0;
    const seenUrls: string[] = [];
    const presignFn = async () => {
      presignCalls += 1;
      return { upload_url: `https://s3.test/put-${presignCalls}`, context_s3_key: `key-${presignCalls}` };
    };
    let put = 0;
    globalThis.fetch = (async (url: string) => {
      seenUrls.push(String(url));
      put += 1;
      return new Response('', { status: put === 1 ? 408 : 200 });
    }) as typeof fetch;

    // The retry's 2 s pause is not under test; the second presign is.
    const key = await uploadWithRetry(presignFn, tarPath, undefined, 1);

    expect(presignCalls).toBe(2);
    expect(key).toBe('key-2');
    expect(seenUrls).toEqual(['https://s3.test/put-1', 'https://s3.test/put-2']);
  }, 15_000);

  test('a non-retryable 403 fails immediately without a second presign', async () => {
    const tarPath = await tinyTar();
    let presignCalls = 0;
    const presignFn = async () => {
      presignCalls += 1;
      return { upload_url: 'https://s3.test/put', context_s3_key: 'key' };
    };
    globalThis.fetch = (async () => new Response('denied', { status: 403 })) as unknown as typeof fetch;

    await expect(uploadWithRetry(presignFn, tarPath)).rejects.toThrow();
    expect(presignCalls).toBe(1);
  }, 15_000);

  test('PHASE 2: an http (non-https) presigned URL is rejected before any PUT', async () => {
    const tarPath = await tinyTar();
    let presignCalls = 0;
    const presignFn = async () => {
      presignCalls += 1;
      return { upload_url: 'http://s3.test/put', context_s3_key: 'key' };
    };
    let puts = 0;
    globalThis.fetch = (async () => {
      puts += 1;
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;

    await expect(
      uploadWithRetry(presignFn, tarPath, { allowLocal: false, allowedHosts: [] }),
    ).rejects.toThrow(/rejected/);
    expect(puts).toBe(0); // never streamed the context to an unsafe URL
    expect(presignCalls).toBe(1); // terminal, not retried
  }, 15_000);

  test('PHASE 2: an SSRF/private presigned URL is rejected before any PUT', async () => {
    const tarPath = await tinyTar();
    const presignFn = async () => ({ upload_url: 'https://169.254.169.254/x', context_s3_key: 'key' });
    let puts = 0;
    globalThis.fetch = (async () => {
      puts += 1;
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;

    await expect(
      uploadWithRetry(presignFn, tarPath, { allowLocal: false, allowedHosts: [] }),
    ).rejects.toThrow(/rejected/);
    expect(puts).toBe(0);
  }, 15_000);

  test('PHASE 2: the PUT refuses redirects (redirect: error)', async () => {
    const tarPath = await tinyTar();
    const presignFn = async () => ({ upload_url: 'https://s3.test/put', context_s3_key: 'key' });
    let sawRedirectError = false;
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      if (init?.redirect === 'error') sawRedirectError = true;
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;

    const key = await uploadWithRetry(presignFn, tarPath, { allowLocal: false, allowedHosts: [] });
    expect(key).toBe('key');
    expect(sawRedirectError).toBe(true);
  }, 15_000);

  test('uploadMinTimeoutMs defaults to 10 min and honors bounded KORTIX_PLATINUM_UPLOAD_MIN_TIMEOUT_MS', () => {
    const prev = process.env.KORTIX_PLATINUM_UPLOAD_MIN_TIMEOUT_MS;
    try {
      delete process.env.KORTIX_PLATINUM_UPLOAD_MIN_TIMEOUT_MS;
      expect(uploadMinTimeoutMs()).toBe(10 * 60_000);
      process.env.KORTIX_PLATINUM_UPLOAD_MIN_TIMEOUT_MS = '1800000';
      expect(uploadMinTimeoutMs()).toBe(1_800_000);
      process.env.KORTIX_PLATINUM_UPLOAD_MIN_TIMEOUT_MS = '1000';
      expect(uploadMinTimeoutMs()).toBe(10 * 60_000);
      process.env.KORTIX_PLATINUM_UPLOAD_MIN_TIMEOUT_MS = '99999999';
      expect(uploadMinTimeoutMs()).toBe(10 * 60_000);
    } finally {
      if (prev === undefined) delete process.env.KORTIX_PLATINUM_UPLOAD_MIN_TIMEOUT_MS;
      else process.env.KORTIX_PLATINUM_UPLOAD_MIN_TIMEOUT_MS = prev;
    }
  });

  test('BUG-02 repro: tmp-reaper sweep between timed-out retries must not delete the in-flight tarball (no ENOENT on attempt 3)', async () => {
    const isolatedTmp = await mkdtemp(join(tmpdir(), 'ptx-reaper-repro-'));
    created.push(isolatedTmp);
    process.env.TMPDIR = isolatedTmp;

    const tarPath = join(isolatedTmp, `kortix-default-synthetic-${crypto.randomUUID()}.tar.gz`);
    const payload = new Uint8Array(4096).fill(42);
    await Bun.write(tarPath, payload);

    let presignCalls = 0;
    const presignFn = async () => {
      presignCalls += 1;
      return { upload_url: `https://s3.test/put-${presignCalls}`, context_s3_key: `key-${presignCalls}` };
    };

    let putAttempt = 0;
    let uploadedByteLength = 0;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      putAttempt += 1;
      if (putAttempt === 1 || putAttempt === 2) {
        if (putAttempt === 2) {
          // Simulate attempt 1 + 2 exceeding tmp-reaper's 30-min MAX_AGE_MS,
          // then the periodic tmp-reaper sweep running before attempt 3.
          const staleAt = new Date(Date.now() - 35 * 60 * 1000);
          await utimes(tarPath, staleAt, staleAt);
          await runTmpReaperSweep();
        }
        const err = new Error('The operation timed out.');
        err.name = 'TimeoutError';
        throw err;
      }
      // Attempt 3 opens and reads the Bun.file(tarPath) body.
      const body = init?.body as Blob;
      uploadedByteLength = (await body.arrayBuffer()).byteLength;
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;

    const key = await uploadWithRetry(presignFn, tarPath, undefined, 1);

    expect(key).toBe('key-3');
    expect(presignCalls).toBe(3);
    expect(uploadedByteLength).toBe(payload.byteLength);
    // Still present until the caller cleans up; after uploadWithRetry returns,
    // an aged file IS reclaimable by tmp-reaper (no permanent pin leak).
    await expect(access(tarPath)).resolves.toBeNull();
    const mtimeAfter = (await stat(tarPath)).mtimeMs;
    expect(Date.now() - mtimeAfter).toBeLessThan(60_000);
    const aged = new Date(Date.now() - 35 * 60 * 1000);
    await utimes(tarPath, aged, aged);
    await runTmpReaperSweep();
    await expect(access(tarPath)).rejects.toThrow();
  }, 15_000);

  test('uploadAttemptTimeoutMs scales large tarballs for slow WAN uplinks while honoring floor and 60-min ceiling', () => {
    const MiB = 1024 * 1024;
    // Small archives keep the 10 min floor.
    expect(uploadAttemptTimeoutMs(10 * MiB, 10 * 60_000)).toBe(10 * 60_000);
    // ~128 MiB context scales above 10 min (~15 min) so slow uplinks do not abort prematurely.
    expect(uploadAttemptTimeoutMs(128 * MiB, 10 * 60_000)).toBe(15 * 60_000);
    // 256 MiB -> 30 min; 512 MiB and 2 GiB cap cleanly at the 60 min ceiling.
    expect(uploadAttemptTimeoutMs(256 * MiB, 10 * 60_000)).toBe(30 * 60_000);
    expect(uploadAttemptTimeoutMs(512 * MiB, 10 * 60_000)).toBe(60 * 60_000);
    expect(uploadAttemptTimeoutMs(2 * 1024 * MiB, 10 * 60_000)).toBe(60 * 60_000);
    // Operator-raised floor wins when larger than the size-scaled timeout.
    expect(uploadAttemptTimeoutMs(128 * MiB, 30 * 60_000)).toBe(30 * 60_000);
  });
});
