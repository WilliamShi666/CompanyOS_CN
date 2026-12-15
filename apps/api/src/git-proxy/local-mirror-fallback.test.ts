/**
 * Clone/fetch through the git proxy when the upstream git host is unreachable.
 *
 * The opt-in local bare mirror serves only `git-upload-pack` traffic. Push
 * (`git-receive-pack`) and permanent errors must keep the original behavior.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Hono } from 'hono';

const execFileAsync = promisify(execFile);

const PROJECT_ID = 'b06a70f1-be0a-4fd0-b052-26fffb92713f';
const UPSTREAM_BASE = 'http://upstream.invalid';
const UNREACHABLE_UPSTREAM_URL = `${UPSTREAM_BASE}/repo.git`;
const UPSTREAM_ADVERTISEMENT =
  '001e# service=git-upload-pack\n0000' +
  '003f' +
  'd'.repeat(40) +
  ' refs/heads/upstream-only\0multi_ack thin-pack side-band\n' +
  '0000';

const realFetch = globalThis.fetch.bind(globalThis);
let authVerdict: any;
let upstreamResult: any;
let upstreamMode: 'ok' | 'hang' | 'fail' = 'fail';
let upstreamHits: Array<{ method: string; path: string; protocol: string | null }> = [];

function upstreamRefusedError(): TypeError {
  return Object.assign(new TypeError('ECONNREFUSED: Unable to connect. Is the computer able to access the url?'), {
    code: 'ECONNREFUSED',
  });
}

// The proxy's upstream fetch is intercepted so an unreachable git host is
// deterministic: this environment drops (rather than refuses) closed local
// ports, which would otherwise hang the test's fetch.
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (!url.startsWith(`${UPSTREAM_BASE}/`)) return realFetch(input, init);
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  upstreamHits.push({
    method: init?.method ?? (input instanceof Request ? input.method : 'GET'),
    path: new URL(url).pathname + new URL(url).search,
    protocol: headers.get('git-protocol'),
  });
  if (upstreamMode === 'fail') throw upstreamRefusedError();
  if (upstreamMode === 'hang') {
    return await new Promise<Response>((_resolve, reject) => {
      const abort = () => reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
      if (init?.signal?.aborted) abort();
      else init?.signal?.addEventListener('abort', abort, { once: true });
    });
  }
  if (url.includes('/info/refs')) {
    return new Response(UPSTREAM_ADVERTISEMENT, {
      status: 200,
      headers: { 'content-type': 'application/x-git-upload-pack-advertisement' },
    });
  }
  return new Response('0008NAK\n', {
    status: 200,
    headers: { 'content-type': 'application/x-git-upload-pack-result' },
  });
}) as typeof fetch;

const realProjects = await import('../projects');
mock.module('../projects', () => ({
  ...realProjects,
  authorizeGitProxy: async () => authVerdict,
  resolveProjectUpstream: async () => upstreamResult,
}));
const realProjectGit = await import('../projects/lib/git');
mock.module('../projects/lib/git', () => ({
  ...realProjectGit,
  loadGitProject: async () => {
    throw new Error('stopped by the test: no background git work');
  },
}));
const realDb = await import('../shared/db');
mock.module('../shared/db', () => ({
  ...realDb,
  db: {
    select: () => ({
      from: () => ({
        where: async () => [{ repoUrl: 'https://example.invalid/managed.git', metadata: {} }],
      }),
    }),
  },
}));
const realMigrationLock = await import('../projects/lib/git-migration-lock');
mock.module('../projects/lib/git-migration-lock', () => ({
  ...realMigrationLock,
  withProjectGitWrite: async (_projectId: string, action: () => Promise<unknown>) => action(),
  GitMigrationBusyError: class extends Error {},
}));

const { gitProxyApp, __resetGitProxyMemosForTests } = await import('./index');
const { logger } = await import('../lib/logger');

spyOn(logger, 'info').mockImplementation(() => {});
spyOn(logger, 'warn').mockImplementation(() => {});
spyOn(console, 'warn').mockImplementation(() => {});

const AUTH = { authorization: `Basic ${Buffer.from('x:kortix_test_token').toString('base64')}` };

let cacheRoot = '';
let mirrorPath = '';
let seedSha = '';
let proxyServer: ReturnType<typeof Bun.serve>;
let proxyBase = '';
let infoRefsUrl = '';
const originalCacheDir = process.env.KORTIX_GIT_CACHE_DIR;
const originalAllowStale = process.env.KORTIX_GIT_ALLOW_STALE_MIRROR;
const originalFetchTimeout = process.env.KORTIX_GIT_REF_FETCH_TIMEOUT_MS;

beforeAll(() => {
  cacheRoot = mkdtempSync(join(tmpdir(), 'kortix-git-fallback-'));
  process.env.KORTIX_GIT_CACHE_DIR = cacheRoot;
  const mirrorName = createHash('sha256').update(PROJECT_ID).digest('hex').slice(0, 32) + '.git';
  mirrorPath = join(cacheRoot, mirrorName);

  const seed = join(cacheRoot, 'seed');
  mkdirSync(seed, { recursive: true });
  const git = (args: string[], cwd = seed) =>
    execFileSync('git', args, { cwd, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }, stdio: 'pipe' });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'test@example.invalid']);
  git(['config', 'user.name', 'Test']);
  writeFileSync(join(seed, 'hello.txt'), 'hello from local mirror\n');
  git(['add', 'hello.txt']);
  git(['commit', '-q', '-m', 'seed']);
  git(['clone', '-q', '--bare', seed, mirrorPath], cacheRoot);
  seedSha = git(['rev-parse', 'refs/heads/main'], mirrorPath).toString('utf8').trim();

  const host = new Hono();
  host.route('/', gitProxyApp);
  proxyServer = Bun.serve({ port: 0, fetch: (req) => host.fetch(req) });
  proxyBase = `http://127.0.0.1:${proxyServer.port}`;
  infoRefsUrl = `${proxyBase}/${PROJECT_ID}.git/info/refs?service=git-upload-pack`;
});

afterAll(() => {
  proxyServer?.stop(true);
  globalThis.fetch = realFetch;
  if (originalCacheDir === undefined) delete process.env.KORTIX_GIT_CACHE_DIR;
  else process.env.KORTIX_GIT_CACHE_DIR = originalCacheDir;
  if (originalAllowStale === undefined) delete process.env.KORTIX_GIT_ALLOW_STALE_MIRROR;
  else process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = originalAllowStale;
  if (originalFetchTimeout === undefined) delete process.env.KORTIX_GIT_REF_FETCH_TIMEOUT_MS;
  else process.env.KORTIX_GIT_REF_FETCH_TIMEOUT_MS = originalFetchTimeout;
  rmSync(cacheRoot, { recursive: true, force: true });
});

beforeEach(() => {
  __resetGitProxyMemosForTests();
  authVerdict = {
    ok: true,
    principal: { kind: 'user', userId: 'user-1', tokenId: 'tok-1' },
    agentGrant: null,
    project: {
      projectId: PROJECT_ID,
      accountId: 'acc-1',
      defaultBranch: 'main',
      repoUrl: 'https://example.invalid/managed.git',
      manifestPath: 'kortix.yaml',
      metadata: {},
    },
  };
  upstreamResult = { url: UNREACHABLE_UPSTREAM_URL, headers: {} };
  upstreamMode = 'fail';
  upstreamHits = [];
  process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
  process.env.KORTIX_GIT_REF_FETCH_TIMEOUT_MS = '300';
});

afterEach(() => {
  __resetGitProxyMemosForTests();
});

async function cloneWithGit(destination: string, protocolVersion: '0' | '2') {
  await execFileAsync(
    'git',
    [
      '-c',
      `protocol.version=${protocolVersion}`,
      'clone',
      '-q',
      `http://x:token@127.0.0.1:${proxyServer.port}/${PROJECT_ID}.git`,
      destination,
    ],
    {
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
      timeout: 15_000,
    },
  );
}

describe('local mirror fallback for git smart HTTP', () => {
  test('v2 info/refs falls back to the local mirror when the upstream refuses the connection', async () => {
    const res = await fetch(infoRefsUrl, { headers: { ...AUTH, 'git-protocol': 'version=2' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/x-git-upload-pack-advertisement');
    expect(res.headers.get('cache-control')).toContain('no-cache');
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.subarray(0, 14).toString('latin1')).toBe('000eversion 2\n');
    expect(body.toString('latin1')).toContain('ls-refs');
  });

  test('v0 info/refs carries the service header and the local refs', async () => {
    const res = await fetch(infoRefsUrl, { headers: AUTH });
    expect(res.status).toBe(200);
    const body = Buffer.from(await res.arrayBuffer()).toString('latin1');
    expect(body.slice(0, 34)).toBe('001e# service=git-upload-pack\n0000');
    expect(body).toContain('refs/heads/main');
    expect(body).toContain(seedSha);
  });

  test('a real protocol v2 git clone succeeds from the local mirror', async () => {
    const dest = join(cacheRoot, 'clone-v2');
    await cloneWithGit(dest, '2');
    expect(readFileSync(join(dest, 'hello.txt'), 'utf8')).toBe('hello from local mirror\n');
    expect(
      execFileSync('git', ['-C', dest, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    ).toBe(seedSha);
  });

  test('a real protocol v0 git clone succeeds from the local mirror', async () => {
    const dest = join(cacheRoot, 'clone-v0');
    await cloneWithGit(dest, '0');
    expect(readFileSync(join(dest, 'hello.txt'), 'utf8')).toBe('hello from local mirror\n');
  });

  test('a real clone falls back when the upstream hangs', async () => {
    upstreamResult = { url: UNREACHABLE_UPSTREAM_URL, headers: {} };
    upstreamMode = 'hang';
    process.env.KORTIX_GIT_REF_FETCH_TIMEOUT_MS = '150';
    const dest = join(cacheRoot, 'clone-hanging-upstream');
    await cloneWithGit(dest, '2');
    expect(readFileSync(join(dest, 'hello.txt'), 'utf8')).toBe('hello from local mirror\n');
  });

  test('a mirror missing its objects fails closed', async () => {
    const brokenRoot = mkdtempSync(join(tmpdir(), 'kortix-git-broken-'));
    const brokenMirror = join(
      brokenRoot,
      createHash('sha256').update(PROJECT_ID).digest('hex').slice(0, 32) + '.git',
    );
    cpSync(mirrorPath, brokenMirror, { recursive: true });
    rmSync(join(brokenMirror, 'objects'), { recursive: true, force: true });
    mkdirSync(join(brokenMirror, 'objects'), { recursive: true });
    const previous = process.env.KORTIX_GIT_CACHE_DIR;
    process.env.KORTIX_GIT_CACHE_DIR = brokenRoot;
    try {
      await expect(cloneWithGit(join(brokenRoot, 'clone-broken'), '2')).rejects.toThrow();
    } finally {
      process.env.KORTIX_GIT_CACHE_DIR = previous;
      rmSync(brokenRoot, { recursive: true, force: true });
    }
  });

  test('a reachable upstream wins and the local mirror is not used', async () => {
    upstreamResult = { url: UNREACHABLE_UPSTREAM_URL, headers: {} };
    upstreamMode = 'ok';
    const res = await fetch(infoRefsUrl, { headers: AUTH });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(UPSTREAM_ADVERTISEMENT);
    expect(upstreamHits).toHaveLength(1);
  });

  test('a hanging upstream is bounded by the fallback timeout', async () => {
    upstreamResult = { url: UNREACHABLE_UPSTREAM_URL, headers: {} };
    upstreamMode = 'hang';
    process.env.KORTIX_GIT_REF_FETCH_TIMEOUT_MS = '150';
    const started = Date.now();
    const res = await fetch(infoRefsUrl, { headers: AUTH });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('refs/heads/main');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test('with the opt-in off, a refused upstream stays a 502 for info/refs and upload-pack', async () => {
    delete process.env.KORTIX_GIT_ALLOW_STALE_MIRROR;
    const info = await fetch(infoRefsUrl, { headers: AUTH });
    expect(info.status).toBe(502);
    expect(await info.text()).toBe('git upstream unreachable');

    const upload = await fetch(`${proxyBase}/${PROJECT_ID}.git/git-upload-pack`, {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/x-git-upload-pack-request' },
      body: '0000',
    });
    expect(upload.status).toBe(502);
  });

  test('a missing local mirror fails closed', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'kortix-git-empty-'));
    const previous = process.env.KORTIX_GIT_CACHE_DIR;
    process.env.KORTIX_GIT_CACHE_DIR = empty;
    try {
      const res = await fetch(infoRefsUrl, { headers: AUTH });
      expect(res.status).toBe(502);
    } finally {
      process.env.KORTIX_GIT_CACHE_DIR = previous;
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test('a shallow local mirror fails closed', async () => {
    writeFileSync(join(mirrorPath, 'shallow'), `${seedSha}\n`);
    try {
      const res = await fetch(infoRefsUrl, { headers: AUTH });
      expect(res.status).toBe(502);
    } finally {
      rmSync(join(mirrorPath, 'shallow'), { force: true });
    }
  });

  test('receive-pack ref discovery never falls back to the local mirror', async () => {
    const res = await fetch(`${proxyBase}/${PROJECT_ID}.git/info/refs?service=git-receive-pack`, {
      headers: AUTH,
    });
    expect(res.status).toBe(502);
  });

  test('POST git-receive-pack never falls back to the local mirror', async () => {
    const res = await fetch(`${proxyBase}/${PROJECT_ID}.git/git-receive-pack`, {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/x-git-receive-pack-request' },
      body: '0000',
    });
    expect(res.status).toBe(502);
  });

  test('a credential failure keeps its 503 and does not use the local mirror', async () => {
    upstreamResult = {
      url: UNREACHABLE_UPSTREAM_URL,
      headers: {},
      credentialUnavailable: 'installation_missing',
    };
    const res = await fetch(infoRefsUrl, { headers: AUTH });
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).error).toBe('git_credential_unavailable');
  });

  test('a project with no upstream stays a 502', async () => {
    upstreamResult = null;
    const res = await fetch(infoRefsUrl, { headers: AUTH });
    expect(res.status).toBe(502);
    expect(await res.text()).toBe('No git upstream is configured for this project');
  });

  test('an authorization refusal never reaches the local mirror', async () => {
    authVerdict = { ok: false, status: 403, message: 'forbidden' };
    const res = await fetch(infoRefsUrl, { headers: AUTH });
    expect(res.status).toBe(403);
  });
});
