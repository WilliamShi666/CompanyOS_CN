import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { repoCachePath } from './git/mirror';
import type { GitBackedProject } from './git/types';
import { readManifest } from './manifest-io';

const exec = promisify(execFile);

const TRANSIENT_STDERR =
  "fatal: unable to access 'https://github.com/example/repo.git/': The requested URL returned error: 503\n";
const AUTH_STDERR =
  "fatal: Authentication failed for 'https://github.com/example/repo.git/'\n";

const ENV_KEYS = [
  'KORTIX_GIT_CACHE_DIR',
  'KORTIX_GIT_REFRESH_INTERVAL_MS',
  'KORTIX_GIT_REF_FETCH_TIMEOUT_MS',
  'KORTIX_GIT_ALLOW_STALE_MIRROR',
  'PATH',
] as const;

const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

const realGit = (() => {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    const candidate = join(dir, 'git');
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('real git not found on PATH');
})();

let root = '';
let remotePath = '';
let seedPath = '';
let project: GitBackedProject;

async function git(args: string[], cwd?: string): Promise<void> {
  await exec('git', args, { cwd });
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

async function warmLocalMirror(): Promise<void> {
  // A README-only seed has no manifest, but the forced read still warms the mirror.
  await readManifest(project, { forceRefresh: true });
}

async function installGitShim(opts: { lsRemoteError: string; fetchSucceeds?: boolean }) {
  const binDir = join(root, 'bin');
  const lsRemoteCountPath = join(root, 'ls-remote-count');
  const fetchCountPath = join(root, 'fetch-count');
  const errorPath = join(root, 'git-error.txt');
  await mkdir(binDir, { recursive: true });
  await writeFile(lsRemoteCountPath, '0');
  await writeFile(fetchCountPath, '0');
  await writeFile(errorPath, opts.lsRemoteError);
  const fetchExit = opts.fetchSucceeds ? 0 : 128;
  const shimPath = join(binDir, 'git');
  await writeFile(
    shimPath,
    `#!/bin/sh
case "$1" in
  ls-remote)
    n=$(cat "${lsRemoteCountPath}")
    printf '%s' "$((n + 1))" > "${lsRemoteCountPath}"
    cat "${errorPath}" >&2
    exit 128
    ;;
  fetch|clone)
    n=$(cat "${fetchCountPath}")
    printf '%s' "$((n + 1))" > "${fetchCountPath}"
    if [ "${fetchExit}" -ne 0 ]; then
      cat "${errorPath}" >&2
    fi
    exit ${fetchExit}
    ;;
  *)
    exec "${realGit}" "$@"
    ;;
esac
`,
  );
  await chmod(shimPath, 0o755);
  process.env.PATH = `${binDir}:${savedEnv.PATH ?? ''}`;
  return {
    lsRemoteCount: async () => Number((await readFile(lsRemoteCountPath, 'utf8')).trim()),
    fetchCount: async () => Number((await readFile(fetchCountPath, 'utf8')).trim()),
  };
}

beforeEach(async () => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  root = await mkdtemp(join(tmpdir(), 'kortix-manifest-sweep-'));
  remotePath = join(root, 'remote.git');
  seedPath = join(root, 'seed');
  process.env.KORTIX_GIT_CACHE_DIR = join(root, 'git-cache');
  process.env.KORTIX_GIT_REFRESH_INTERVAL_MS = '0';
  process.env.KORTIX_GIT_REF_FETCH_TIMEOUT_MS = '1000';
  delete process.env.KORTIX_GIT_ALLOW_STALE_MIRROR;
  project = {
    projectId: `manifest-sweep-${crypto.randomUUID()}`,
    repoUrl: remotePath,
    defaultBranch: 'main',
    manifestPath: 'kortix.yaml',
    gitAuthToken: 'synthetic',
  };
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(root, { recursive: true, force: true });
});

describe('connector sweep manifest reads under a transient upstream failure', () => {
  test('opt-in reads the local mirror without a forced fetch or clone', async () => {
    await seed('default_agent: support\n');
    await warmLocalMirror();
    const counts = await installGitShim({ lsRemoteError: TRANSIENT_STDERR });
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';

    const manifest = await readManifest(project, { reuseAtTip: true });

    expect(manifest?.raw.default_agent).toBe('support');
    expect(await counts.lsRemoteCount()).toBe(1);
    expect(await counts.fetchCount()).toBe(0);
  });

  test('opt-in with no local mirror fails closed without cloning', async () => {
    await seed('default_agent: support\n');
    const counts = await installGitShim({ lsRemoteError: TRANSIENT_STDERR });
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';

    expect(await readManifest(project, { reuseAtTip: true })).toBeNull();
    expect(await counts.lsRemoteCount()).toBe(1);
    expect(await counts.fetchCount()).toBe(0);
  });

  test('opt-in rejects a shallow local mirror', async () => {
    await seed('default_agent: support\n');
    await warmLocalMirror();
    await writeFile(join(repoCachePath(project), 'shallow'), '');
    const counts = await installGitShim({ lsRemoteError: TRANSIENT_STDERR });
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';

    expect(await readManifest(project, { reuseAtTip: true })).toBeNull();
    expect(await counts.lsRemoteCount()).toBe(1);
    expect(await counts.fetchCount()).toBe(0);
  });

  test('opt-in keeps returning null when the local mirror has no manifest', async () => {
    await seed(null);
    await warmLocalMirror();
    const counts = await installGitShim({ lsRemoteError: TRANSIENT_STDERR });
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';

    expect(await readManifest(project, { reuseAtTip: true })).toBeNull();
    expect(await counts.lsRemoteCount()).toBe(1);
    expect(await counts.fetchCount()).toBe(0);
  });

  test('opt-in does not hide a permanent authentication failure', async () => {
    await seed('default_agent: support\n');
    await warmLocalMirror();
    const counts = await installGitShim({ lsRemoteError: AUTH_STDERR });
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';

    await expect(
      readManifest(project, { reuseAtTip: true, rethrowReadErrors: true }),
    ).rejects.toThrow(/Authentication failed/);
    expect(await counts.lsRemoteCount()).toBe(1);
    expect(await counts.fetchCount()).toBe(0);
  });

  test('without the opt-in a failed tip probe still attempts the forced fetch', async () => {
    await seed('default_agent: support\n');
    await warmLocalMirror();
    const counts = await installGitShim({ lsRemoteError: TRANSIENT_STDERR, fetchSucceeds: true });

    const manifest = await readManifest(project, { reuseAtTip: true });

    expect(manifest?.raw.default_agent).toBe('support');
    expect(await counts.lsRemoteCount()).toBe(1);
    expect(await counts.fetchCount()).toBeGreaterThan(0);
  });
});
