import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { runWithContext } from '../../lib/request-context';
import { grantFromLoadedAgents, loadProjectAgents } from '../agents';
import { readManifest } from '../manifest-io';
import { readManifestFromRepo } from './files';
import { allowStaleMirrorReads, invalidateProjectMirror, refreshMirror } from './mirror';
import type { GitBackedProject } from './types';

const exec = promisify(execFile);

const NARROW_MANIFEST = `default_agent: worker
agents:
  worker:
    secrets: [KEY]
    connectors: [github]
`;

const WIDE_MANIFEST = `default_agent: worker
agents:
  worker:
    secrets: all
    connectors: all
`;

const TRANSIENT_STDERR =
  "fatal: unable to access 'https://github.com/example/repo.git/': The requested URL returned error: 503\n";

const AUTH_STDERR =
  "fatal: Authentication failed for 'https://github.com/example/repo.git/'\n";

const ENV_KEYS = [
  'KORTIX_GIT_CACHE_DIR',
  'KORTIX_GIT_REFRESH_INTERVAL_MS',
  'KORTIX_GIT_REF_FETCH_TIMEOUT_MS',
  'KORTIX_GIT_VIEW_FETCH_TIMEOUT_MS',
  'KORTIX_GIT_ALLOW_STALE_MIRROR',
  'PATH',
] as const;

const realGit = (() => {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    const candidate = join(dir, 'git');
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('real git not found on PATH');
})();

type TestProject = GitBackedProject & { metadata: Record<string, never> };

let root = '';
let remotePath = '';
let seedPath = '';
let project: TestProject;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

async function git(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await exec('git', args, { cwd });
  return stdout.trim();
}

async function seed(manifest: string | null): Promise<void> {
  await git(['init', '--bare', remotePath]);
  await mkdir(seedPath, { recursive: true });
  await git(['init', '--initial-branch=main', seedPath]);
  await git(['config', 'user.name', 'Kortix Test'], seedPath);
  await git(['config', 'user.email', 'test@kortix.invalid'], seedPath);
  await writeFile(join(seedPath, manifest === null ? 'README.md' : 'kortix.yaml'), manifest ?? 'seed\n');
  await git(['add', '.'], seedPath);
  await git(['commit', '-m', 'seed'], seedPath);
  await git(['remote', 'add', 'origin', remotePath], seedPath);
  await git(['push', 'origin', 'main'], seedPath);
  await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], remotePath);
}

async function pushManifest(manifest: string): Promise<void> {
  await writeFile(join(seedPath, 'kortix.yaml'), manifest);
  await git(['add', 'kortix.yaml'], seedPath);
  await git(['commit', '-m', 'update manifest'], seedPath);
  await git(['push', 'origin', 'main'], seedPath);
}

async function warmManifest(): Promise<void> {
  await loadProjectAgents(project, { forceRefresh: true, rethrowReadErrors: true });
  invalidateProjectMirror(project.projectId);
}

async function installFetchFailure(
  stderr: string,
  commands: readonly string[] = ['fetch'],
): Promise<() => Promise<number>> {
  const binDir = join(root, 'bin');
  const countPath = join(root, 'fetch-count');
  const errorPath = join(root, 'fetch-error.txt');
  await mkdir(binDir, { recursive: true });
  await writeFile(countPath, '0');
  await writeFile(errorPath, stderr);
  const shimPath = join(binDir, 'git');
  const commandPattern = commands.join('|');
  await writeFile(
    shimPath,
    `#!/bin/sh
case "$1" in
  ${commandPattern})
    n=$(cat "${countPath}")
    printf '%s' "$((n + 1))" > "${countPath}"
    cat "${errorPath}" >&2
    exit 128
    ;;
  *)
    exec "${realGit}" "$@"
    ;;
esac
`,
  );
  await chmod(shimPath, 0o755);
  process.env.PATH = `${binDir}:${savedEnv.PATH ?? ''}`;
  return async () => Number((await readFile(countPath, 'utf8')).trim());
}

/** A `git fetch` that hangs past the mirror fetch budget, then fails transiently. */
async function installSlowFetchFailure(stderr: string, delaySeconds: number): Promise<void> {
  const binDir = join(root, 'bin');
  const errorPath = join(root, 'fetch-error.txt');
  await mkdir(binDir, { recursive: true });
  await writeFile(errorPath, stderr);
  const shimPath = join(binDir, 'git');
  await writeFile(
    shimPath,
    `#!/bin/sh
case "$1" in
  fetch)
    sleep ${delaySeconds}
    cat "${errorPath}" >&2
    exit 128
    ;;
  *)
    exec "${realGit}" "$@"
    ;;
esac
`,
  );
  await chmod(shimPath, 0o755);
  process.env.PATH = `${binDir}:${savedEnv.PATH ?? ''}`;
}

beforeEach(async () => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  root = await mkdtemp(join(tmpdir(), 'kortix-stale-manifest-'));
  remotePath = join(root, 'remote.git');
  seedPath = join(root, 'seed');
  process.env.KORTIX_GIT_CACHE_DIR = join(root, 'git-cache');
  process.env.KORTIX_GIT_REFRESH_INTERVAL_MS = '0';
  process.env.KORTIX_GIT_REF_FETCH_TIMEOUT_MS = '1000';
  delete process.env.KORTIX_GIT_ALLOW_STALE_MIRROR;
  project = {
    projectId: `stale-manifest-${crypto.randomUUID()}`,
    repoUrl: remotePath,
    defaultBranch: 'main',
    manifestPath: 'kortix.yaml',
    gitAuthToken: 'synthetic',
    metadata: {},
  };
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(root, { recursive: true, force: true });
});

describe('manifest reads after a transient mirror failure', () => {
  test('read the local mirror when opted in, without widening grants', async () => {
    await seed(NARROW_MANIFEST);
    await warmManifest();
    await pushManifest(WIDE_MANIFEST);
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    const fetchAttempts = await installFetchFailure(TRANSIENT_STDERR);

    const loaded = await loadProjectAgents(project, { forceRefresh: 'tip-proof', rethrowReadErrors: true });
    expect(loaded.errors).toEqual([]);
    const grant = grantFromLoadedAgents('worker', loaded);
    expect(grant?.env).toEqual(['KEY']);
    expect(grant?.connectors).toEqual(['github']);
    expect(await fetchAttempts()).toBeGreaterThan(0);
  });

  test('keep failing closed when the opt-in is unset', async () => {
    await seed(NARROW_MANIFEST);
    await warmManifest();
    const fetchAttempts = await installFetchFailure(TRANSIENT_STDERR);

    await expect(
      loadProjectAgents(project, { forceRefresh: 'tip-proof', rethrowReadErrors: true }),
    ).rejects.toThrow();
    expect(await fetchAttempts()).toBeGreaterThan(0);
  });

  test('do not fall back on a permanent authentication failure', async () => {
    await seed(NARROW_MANIFEST);
    await warmManifest();
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    await installFetchFailure(AUTH_STDERR);

    await expect(
      loadProjectAgents(project, { forceRefresh: 'tip-proof', rethrowReadErrors: true }),
    ).rejects.toThrow();
  });

  test('do not fall back when the local mirror has no manifest', async () => {
    await seed(null);
    await refreshMirror(project, true);
    invalidateProjectMirror(project.projectId);
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    await installFetchFailure(TRANSIENT_STDERR);

    await expect(
      loadProjectAgents(project, { forceRefresh: 'tip-proof', rethrowReadErrors: true }),
    ).rejects.toThrow();
  });

  test('do not fall back when the local mirror lacks the default branch', async () => {
    await seed(NARROW_MANIFEST);
    await warmManifest();
    project = { ...project, defaultBranch: 'missing' };
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    await installFetchFailure(TRANSIENT_STDERR);

    await expect(
      loadProjectAgents(project, { forceRefresh: 'tip-proof', rethrowReadErrors: true }),
    ).rejects.toThrow();
  });

  test('do not fall back to a local manifest that does not parse', async () => {
    await seed('agents: [unclosed\n');
    await refreshMirror(project, true);
    invalidateProjectMirror(project.projectId);
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    await installFetchFailure(TRANSIENT_STDERR);

    await expect(
      loadProjectAgents(project, { forceRefresh: 'tip-proof', rethrowReadErrors: true }),
    ).rejects.toThrow();
  });

  test('a forced manifest read falls back to the warm mirror without a full-fetch retry chain', async () => {
    await seed(NARROW_MANIFEST);
    await warmManifest();
    const staleCommit = await git(['rev-parse', 'HEAD'], seedPath);
    await pushManifest(WIDE_MANIFEST);
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    const fetchAttempts = await installFetchFailure(TRANSIENT_STDERR);

    const loaded = await loadProjectAgents(project, { forceRefresh: true, rethrowReadErrors: true });

    expect(loaded.errors).toEqual([]);
    expect(loaded.manifest?.commit).toBe(staleCommit);
    const grant = grantFromLoadedAgents('worker', loaded);
    expect(grant?.env).toEqual(['KEY']);
    expect(grant?.connectors).toEqual(['github']);
    expect(await fetchAttempts()).toBe(1);
  });

  test('readManifestFromRepo forced branch read uses the warm mirror on a transient failure', async () => {
    await seed(NARROW_MANIFEST);
    await warmManifest();
    const staleCommit = await git(['rev-parse', 'HEAD'], seedPath);
    await pushManifest(WIDE_MANIFEST);
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    const fetchAttempts = await installFetchFailure(TRANSIENT_STDERR);

    const manifest = await readManifestFromRepo(project, ['kortix.yaml'], 'main', {
      forceRefresh: true,
      strictRef: true,
    });

    expect(manifest?.commit).toBe(staleCommit);
    expect(manifest?.content).toContain('secrets: [KEY]');
    expect(await fetchAttempts()).toBe(1);
  });

  test('a forced manifest read keeps permanent auth failures loud', async () => {
    await seed(NARROW_MANIFEST);
    await warmManifest();
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    const fetchAttempts = await installFetchFailure(AUTH_STDERR);

    await expect(
      loadProjectAgents(project, { forceRefresh: true, rethrowReadErrors: true }),
    ).rejects.toThrow();
    expect(await fetchAttempts()).toBe(1);
  });

  test('a forced manifest read without the opt-in keeps the branch then full-fetch path', async () => {
    await seed(NARROW_MANIFEST);
    await warmManifest();
    const fetchAttempts = await installFetchFailure(AUTH_STDERR);

    await expect(
      loadProjectAgents(project, { forceRefresh: true, rethrowReadErrors: true }),
    ).rejects.toThrow();
    expect(await fetchAttempts()).toBe(2);
  });

  test('do not fabricate a stale manifest when no local mirror exists', async () => {
    await seed(NARROW_MANIFEST);
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    const fetchAttempts = await installFetchFailure(AUTH_STDERR, ['clone', 'fetch']);

    await expect(
      loadProjectAgents(project, { forceRefresh: true, rethrowReadErrors: true }),
    ).rejects.toThrow();
    expect(await fetchAttempts()).toBe(1);
  });

  test('an unforced manifest read is bounded and serves the local mirror when opted in', async () => {
    await seed(NARROW_MANIFEST);
    await warmManifest();
    const staleCommit = await git(['rev-parse', 'HEAD'], seedPath);
    await pushManifest(WIDE_MANIFEST);
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    process.env.KORTIX_GIT_REF_FETCH_TIMEOUT_MS = '300';
    await installSlowFetchFailure(TRANSIENT_STDERR, 5);

    const started = Date.now();
    const manifest = await readManifest(project, { rethrowReadErrors: true });

    expect(manifest?.commit).toBe(staleCommit);
    expect(manifest?.source).toContain('secrets: [KEY]');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test('an unforced manifest read keeps a permanent auth failure loud when opted in', async () => {
    await seed(NARROW_MANIFEST);
    await warmManifest();
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    const fetchAttempts = await installFetchFailure(AUTH_STDERR);

    await expect(readManifest(project, { rethrowReadErrors: true })).rejects.toThrow();
    expect(await fetchAttempts()).toBe(1);
  });

  test('a page-view manifest read serves the local mirror without waiting on a slow fetch', async () => {
    await seed(NARROW_MANIFEST);
    await warmManifest();
    const staleCommit = await git(['rev-parse', 'HEAD'], seedPath);
    await pushManifest(WIDE_MANIFEST);
    process.env.KORTIX_GIT_VIEW_FETCH_TIMEOUT_MS = '300';
    await installSlowFetchFailure(TRANSIENT_STDERR, 5);

    const started = Date.now();
    const manifest = await runWithContext('GET', '/v1/workspaces/x/triggers/all', () => {
      allowStaleMirrorReads();
      return readManifest(project, { rethrowReadErrors: true });
    });

    expect(manifest?.commit).toBe(staleCommit);
    expect(manifest?.source).toContain('secrets: [KEY]');
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
