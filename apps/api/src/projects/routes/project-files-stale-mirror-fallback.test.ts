/**
 * GET /files and /files/search during a transient git mirror outage.
 *
 * The test drives the real handlers through `projectsApp` against a real bare
 * mirror. Only access, git auth, the read view, the git refresh, and the
 * visibility denier are stubbed (`mock.module` is process-global, so this
 * runs in its own file).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { config } from '../../config';

const PROJECT_ID = '00000000-0000-4000-a000-000000043043';
const ACCOUNT_ID = '00000000-0000-4000-a000-000000043044';
const USER_ID = '00000000-0000-4000-a000-000000043045';

const exec = promisify(execFile);

let root = '';
let remotePath = '';
let seedPath = '';
let outage = false;
let hidden: (path: string) => boolean = () => false;
let deniedPrefix: string | null = null;
let refsVisible = true;
let remoteDenierCalls = 0;
let localDenierCalls = 0;
let previousCacheDir: string | undefined;
let previousObjectStore: typeof config.KORTIX_GIT_OBJECT_STORE;
let previousAllowStale: string | undefined;

async function git(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await exec('git', args, { cwd });
  return stdout.trim();
}

const realDb = await import('../../shared/db');
mock.module('../../shared/db', () => ({
  ...realDb,
  withDbTransaction: <T,>(action: () => Promise<T>): Promise<T> => action(),
  hasDatabase: () => true,
  db: new Proxy({}, {
    get: () => () => new Proxy({}, { get: () => () => ({ returning: async () => [] }) }),
  }),
}));

const realMirror = await import('../git/mirror');
const realRefreshMirror = realMirror.refreshMirror;
mock.module('../git/mirror', () => ({
  ...realMirror,
  refreshMirror: async (project: Parameters<typeof realMirror.refreshMirror>[0], force?: boolean, opts?: Parameters<typeof realMirror.refreshMirror>[2], retries?: number) => {
    if (outage) {
      throw new realMirror.GitOperationError({
        kind: 'failed',
        message: "fatal: unable to access 'https://github.com/example/repo.git/': The requested URL returned error: 503",
        gitArgs: ['fetch'],
        stderr: "fatal: unable to access 'https://github.com/example/repo.git/': The requested URL returned error: 503",
        exitCode: 128,
      });
    }
    return realRefreshMirror(project, force, opts, retries);
  },
}));

const realAccess = await import('../lib/access');
mock.module('../lib/access', () => ({
  ...realAccess,
  loadProjectForUser: async () => ({
    userId: USER_ID,
    row: {
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
      defaultBranch: 'main',
      repoUrl: remotePath,
      manifestPath: 'kortix.yaml',
      metadata: {},
    },
    projectRole: 'member',
    effectiveRole: 'member',
  }),
  assertProjectCapability: async () => {},
}));

const realGitLib = await import('../lib/git');
mock.module('../lib/git', () => ({
  ...realGitLib,
  withProjectGitAuth: async (row: Record<string, unknown>) => ({ ...row, gitAuthToken: null, gitAuthHeaders: {} }),
}));

const realResources = await import('../lib/project-resources');
mock.module('../lib/project-resources', () => ({
  ...realResources,
  resourceDenierAtRef: async () => {
    remoteDenierCalls += 1;
    return {
      isDenied: (path: string) => hidden(path),
      containsDenied: (path: string) => deniedPrefix !== null && (path === deniedPrefix || path.startsWith(`${deniedPrefix}/`)),
      denied: [],
    };
  },
  resourceDenierAtRefLocal: async () => {
    localDenierCalls += 1;
    return {
      isDenied: (path: string) => hidden(path),
      containsDenied: (path: string) => deniedPrefix !== null && (path === deniedPrefix || path.startsWith(`${deniedPrefix}/`)),
      denied: [],
    };
  },
}));

const realReadView = await import('../lib/project-read-view');
mock.module('../lib/project-read-view', () => ({
  ...realReadView,
  projectReadView: async () => ({
    full: true,
    where: () => undefined,
    allows: async () => true,
    refsVisible: async () => refsVisible,
    refsWhere: () => undefined,
    visibleSessionIds: async (ids: readonly string[]) => new Set(ids),
    openableSessionIds: async (ids: readonly string[]) => new Set(ids),
  }),
}));

const { resetFilesStaleFallbackStateForTests } = await import('../git/files');
const { projectsApp } = await import('../lib/app');
(await import('./project-files')).registerProjectFilesRoutes();

beforeAll(async () => {
  previousCacheDir = process.env.KORTIX_GIT_CACHE_DIR;
  previousAllowStale = process.env.KORTIX_GIT_ALLOW_STALE_MIRROR;
  previousObjectStore = config.KORTIX_GIT_OBJECT_STORE;
  root = await mkdtemp(join(tmpdir(), 'kortix-files-route-fallback-'));
  remotePath = join(root, 'remote.git');
  seedPath = join(root, 'seed');
  process.env.KORTIX_GIT_CACHE_DIR = join(root, 'git-cache');
  config.KORTIX_GIT_OBJECT_STORE = 'full';
  await git(['init', '--bare', remotePath]);
  await mkdir(seedPath, { recursive: true });
  await git(['init', '--initial-branch=main', seedPath]);
  await git(['config', 'user.name', 'Kortix Test'], seedPath);
  await git(['config', 'user.email', 'test@kortix.invalid'], seedPath);
  await mkdir(join(seedPath, 'docs'), { recursive: true });
  await writeFile(join(seedPath, 'README.md'), 'hello needle\n');
  await writeFile(join(seedPath, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x7f]));
  await writeFile(join(seedPath, 'docs', 'guide.md'), 'guide needle\n');
  await writeFile(join(seedPath, 'docs', 'other.txt'), 'other content\n');
  await writeFile(join(seedPath, 'kortix.yaml'), 'default_agent: worker\n');
  await git(['add', '.'], seedPath);
  await git(['commit', '-m', 'seed'], seedPath);
  await git(['remote', 'add', 'origin', remotePath], seedPath);
  await git(['push', 'origin', 'main'], seedPath);
  await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], remotePath);
  await realRefreshMirror(
    {
      projectId: PROJECT_ID,
      repoUrl: remotePath,
      defaultBranch: 'main',
      manifestPath: 'kortix.yaml',
      gitAuthToken: 'synthetic',
    },
    true,
  );
});

afterAll(async () => {
  if (previousCacheDir === undefined) delete process.env.KORTIX_GIT_CACHE_DIR;
  else process.env.KORTIX_GIT_CACHE_DIR = previousCacheDir;
  if (previousAllowStale === undefined) delete process.env.KORTIX_GIT_ALLOW_STALE_MIRROR;
  else process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = previousAllowStale;
  config.KORTIX_GIT_OBJECT_STORE = previousObjectStore;
  if (root) await rm(root, { recursive: true, force: true });
});

beforeEach(() => {
  outage = false;
  hidden = () => false;
  deniedPrefix = null;
  refsVisible = true;
  remoteDenierCalls = 0;
  localDenierCalls = 0;
  resetFilesStaleFallbackStateForTests();
  delete process.env.KORTIX_GIT_ALLOW_STALE_MIRROR;
});

async function get(path: string) {
  const res = await projectsApp.request(`/${PROJECT_ID}${path}`);
  return { status: res.status, headers: res.headers, body: await res.json() as any };
}

async function getRaw(path: string) {
  const res = await projectsApp.request(`/${PROJECT_ID}${path}`);
  return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) };
}

async function getStatus(path: string) {
  const res = await projectsApp.request(`/${PROJECT_ID}${path}`);
  return { status: res.status, text: await res.text() };
}

describe('project file routes after a transient mirror failure', () => {
  test('serve folder listings, recursive listings, and search from the local mirror without a remote denier', async () => {
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    outage = true;

    const folder = await get('/files?depth=1&path=docs');
    expect(folder.status).toBe(200);
    expect(folder.body.entries.map((entry: { path: string }) => entry.path)).toEqual(['docs/guide.md', 'docs/other.txt']);

    const recursive = await get('/files?path=docs');
    expect(recursive.status).toBe(200);
    expect(recursive.body.map((entry: { path: string }) => entry.path)).toEqual(['docs/guide.md', 'docs/other.txt']);

    const names = await get('/files/search?q=guide');
    expect(names.status).toBe(200);
    expect(names.body).toEqual({ query: 'guide', ref: 'main', content_search: false, results: [{ path: 'docs/guide.md' }] });

    const content = await get('/files/search?q=needle&content=1');
    expect(content.status).toBe(200);
    expect(content.body.results.map((match: { path: string }) => match.path)).toEqual(['README.md', 'docs/guide.md']);

    expect(remoteDenierCalls).toBe(0);
    expect(localDenierCalls).toBeGreaterThanOrEqual(4);
  });

  test('keep hiding scoped-out files on the local fallback path', async () => {
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    outage = true;
    hidden = (path) => path === 'docs/guide.md';

    const folder = await get('/files?depth=1&path=docs');
    expect(folder.body.entries.map((entry: { path: string }) => entry.path)).toEqual(['docs/other.txt']);

    const recursive = await get('/files?path=docs');
    expect(recursive.body.map((entry: { path: string }) => entry.path)).toEqual(['docs/other.txt']);

    const names = await get('/files/search?q=guide');
    expect(names.body.results).toEqual([]);

    const content = await get('/files/search?q=needle&content=1');
    expect(content.body.results.map((match: { path: string }) => match.path)).toEqual(['README.md']);
  });

  test('keep the existing unavailable behavior when the stale-mirror opt-in is unset', async () => {
    outage = true;

    const folder = await get('/files?depth=1&path=docs');
    expect(folder.status).toBe(200);
    expect(folder.headers.get('X-Kortix-Repo-Status')).toBe('unavailable');
    expect(folder.body.entries).toEqual([]);
    expect(localDenierCalls).toBe(0);
  });

  test('serve /files/archive from the local mirror during a transient outage', async () => {
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    outage = true;

    const archive = await getRaw('/files/archive?path=docs');
    expect(archive.status).toBe(200);
    expect(archive.headers.get('content-type')).toBe('application/zip');
    expect(archive.bytes[0]).toBe(0x50);
    expect(archive.bytes[1]).toBe(0x4b);
    const listing = Buffer.from(archive.bytes).toString('latin1');
    expect(listing).toContain('guide.md');
    expect(listing).toContain('other.txt');
    expect(listing).not.toContain('README.md');
    expect(remoteDenierCalls).toBe(0);
    expect(localDenierCalls).toBeGreaterThanOrEqual(1);
  });

  test('keep the archive visibility refusal on the local fallback path', async () => {
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    outage = true;
    deniedPrefix = 'docs';

    const archive = await get('/files/archive?path=docs');
    expect(archive.status).toBe(403);
    expect(remoteDenierCalls).toBe(0);
    expect(localDenierCalls).toBeGreaterThanOrEqual(1);
  });

  test('keep the existing archive failure when the stale-mirror opt-in is unset', async () => {
    outage = true;

    const archive = await get('/files/archive?path=docs');
    expect(archive.status).toBe(400);
    expect(localDenierCalls).toBe(0);
  });

  test('serve /files/content and /files/raw from the local mirror during a transient outage', async () => {
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    outage = true;

    const content = await get('/files/content?path=docs/guide.md');
    expect(content.status).toBe(200);
    expect(content.body.path).toBe('docs/guide.md');
    expect(content.body.ref).toBe('main');
    expect(content.body.content).toBe('guide needle\n');
    expect(content.body.revision).toBe(
      createHash('sha1').update('blob 13\0guide needle\n').digest('hex'),
    );

    const rawBinary = await getRaw('/files/raw?path=logo.png');
    expect(rawBinary.status).toBe(200);
    expect(rawBinary.headers.get('content-type')).toBe('application/octet-stream');
    expect(rawBinary.headers.get('cache-control')).toBe('no-store');
    expect(Buffer.from(rawBinary.bytes)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x7f]),
    );

    const rawText = await getRaw('/files/raw?path=docs/guide.md');
    expect(rawText.status).toBe(200);
    expect(Buffer.from(rawText.bytes).toString('utf8')).toBe('guide needle\n');
    expect(remoteDenierCalls).toBe(0);
    expect(localDenierCalls).toBeGreaterThanOrEqual(3);
  });

  test('keep hiding scoped-out files on the content and raw fallback paths', async () => {
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    outage = true;
    hidden = (path) => path === 'docs/guide.md';

    const content = await get('/files/content?path=docs/guide.md');
    expect(content.status).toBe(404);
    expect(content.body).toEqual({ error: 'File not found' });

    const raw = await getRaw('/files/raw?path=docs/guide.md');
    expect(raw.status).toBe(404);

    const visible = await get('/files/content?path=README.md');
    expect(visible.status).toBe(200);
    expect(visible.body.content).toBe('hello needle\n');
    expect(remoteDenierCalls).toBe(0);
  });

  test('return ref not found for refs the caller may not open on the local fallback', async () => {
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    outage = true;
    refsVisible = false;

    const content = await get('/files/content?path=README.md');
    expect(content.status).toBe(404);
    expect(content.body).toEqual({ error: 'ref not found' });

    const raw = await getRaw('/files/raw?path=README.md');
    expect(raw.status).toBe(404);
    expect(localDenierCalls).toBe(0);
  });

  test('fail closed when the local mirror cannot answer content or raw', async () => {
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    outage = true;

    const missingRef = await getStatus('/files/content?path=README.md&ref=missing-branch');
    expect(missingRef.status).not.toBe(200);

    const missingPath = await getStatus('/files/raw?path=missing/file.bin');
    expect(missingPath.status).not.toBe(200);
  });

  test('keep the existing content and raw failure when the stale-mirror opt-in is unset', async () => {
    outage = true;

    const content = await getStatus('/files/content?path=docs/guide.md');
    expect(content.status).not.toBe(200);
    const raw = await getStatus('/files/raw?path=docs/guide.md');
    expect(raw.status).not.toBe(200);
    expect(localDenierCalls).toBe(0);
  });
});
