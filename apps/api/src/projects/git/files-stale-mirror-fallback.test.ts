import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { config } from '../../config';
import {
  RepoContentTooLargeError,
  RepoFileNotFoundError,
  archiveLocalRepoSubtree,
  grepLocalRepoFiles,
  listLocalRepoDirectory,
  listLocalRepoFiles,
  readLocalRepoFileBytes,
  resetFilesStaleFallbackStateForTests,
  withFilesStaleMirrorFallback,
} from './files';
import { GitOperationError, refreshMirror } from './mirror';
import type { GitBackedProject } from './types';
import { sessionReadRefLocal } from '../lib/session-read-ref';

const exec = promisify(execFile);

const ENV_KEYS = [
  'KORTIX_GIT_CACHE_DIR',
  'KORTIX_GIT_OBJECT_STORE',
  'KORTIX_GIT_REFRESH_INTERVAL_MS',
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
let savedObjectStore: typeof config.KORTIX_GIT_OBJECT_STORE;

async function git(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await exec('git', args, { cwd });
  return stdout.trim();
}

async function seedRepo(): Promise<void> {
  await git(['init', '--bare', remotePath]);
  await mkdir(seedPath, { recursive: true });
  await git(['init', '--initial-branch=main', seedPath]);
  await git(['config', 'user.name', 'Kortix Test'], seedPath);
  await git(['config', 'user.email', 'test@kortix.invalid'], seedPath);
  await mkdir(join(seedPath, 'docs'), { recursive: true });
  await writeFile(join(seedPath, 'README.md'), 'hello needle\n');
  await writeFile(join(seedPath, 'docs', 'guide.md'), 'guide needle\n');
  await writeFile(join(seedPath, 'docs', 'other.txt'), 'other content\n');
  await writeFile(join(seedPath, 'kortix.yaml'), 'default_agent: worker\n');
  await git(['add', '.'], seedPath);
  await git(['commit', '-m', 'seed'], seedPath);
  await git(['remote', 'add', 'origin', remotePath], seedPath);
  await git(['push', 'origin', 'main'], seedPath);
  await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], remotePath);
}

async function warmMirror(target: TestProject): Promise<string> {
  return refreshMirror(target, true);
}

interface GitShim {
  calls: () => Promise<string[]>;
  nonRemoteCalls: () => Promise<string[]>;
}

async function installGitShim(): Promise<GitShim> {
  const binDir = join(root, 'bin');
  const logPath = join(root, 'git-calls.log');
  await mkdir(binDir, { recursive: true });
  await writeFile(logPath, '');
  const shimPath = join(binDir, 'git');
  await writeFile(
    shimPath,
    `#!/bin/sh
printf '%s\\n' "$*" >> "${logPath}"
exec "${realGit}" "$@"
`,
  );
  await chmod(shimPath, 0o755);
  process.env.PATH = `${binDir}:${savedEnv.PATH ?? ''}`;
  const calls = async () => (await readFile(logPath, 'utf8')).split('\n').filter(Boolean);
  return {
    calls,
    nonRemoteCalls: async () =>
      (await calls()).filter((line) => !/^(?:fetch|clone|ls-remote|push|pull|remote|submodule)\b/.test(line)),
  };
}

function transientError(message = "fatal: unable to access 'https://github.com/example/repo.git/': The requested URL returned error: 503"): GitOperationError {
  return new GitOperationError({
    kind: 'failed',
    message,
    gitArgs: ['fetch'],
    stderr: message,
    exitCode: 128,
  });
}

beforeEach(async () => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  savedObjectStore = config.KORTIX_GIT_OBJECT_STORE;
  root = await mkdtemp(join(tmpdir(), 'kortix-files-stale-fallback-'));
  remotePath = join(root, 'remote.git');
  seedPath = join(root, 'seed');
  process.env.KORTIX_GIT_CACHE_DIR = join(root, 'git-cache');
  process.env.KORTIX_GIT_OBJECT_STORE = 'full';
  config.KORTIX_GIT_OBJECT_STORE = 'full';
  process.env.KORTIX_GIT_REFRESH_INTERVAL_MS = '0';
  delete process.env.KORTIX_GIT_ALLOW_STALE_MIRROR;
  resetFilesStaleFallbackStateForTests();
  project = {
    projectId: `stale-files-${crypto.randomUUID()}`,
    repoUrl: remotePath,
    defaultBranch: 'main',
    manifestPath: 'kortix.yaml',
    gitAuthToken: 'synthetic',
    metadata: {},
  };
});

afterEach(async () => {
  resetFilesStaleFallbackStateForTests();
  config.KORTIX_GIT_OBJECT_STORE = savedObjectStore;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(root, { recursive: true, force: true });
});

describe('local mirror file reads', () => {
  test('list files and folders and search content without a remote command', async () => {
    await seedRepo();
    const repoPath = await warmMirror(project);
    const head = await git(['rev-parse', 'main'], repoPath);
    const shim = await installGitShim();

    const files = await listLocalRepoFiles(project);
    expect(files?.commit).toBe(head);
    expect(files?.files.map((file) => file.path).sort()).toEqual([
      'README.md',
      'docs/guide.md',
      'docs/other.txt',
      'kortix.yaml',
    ]);

    const docs = await listLocalRepoFiles(project, 'main', 'docs');
    expect(docs?.files.map((file) => file.path)).toEqual(['docs/guide.md', 'docs/other.txt']);

    const directory = await listLocalRepoDirectory(project, 'main', 'docs');
    expect(directory?.commit).toBe(head);
    expect(directory?.entries).toEqual([
      { path: 'docs/guide.md', type: 'file' },
      { path: 'docs/other.txt', type: 'file' },
    ]);

    const matches = await grepLocalRepoFiles(project, 'needle', 'main');
    expect(matches?.commit).toBe(head);
    expect(matches?.matches.map((match) => `${match.path}:${match.line_number}:${match.line_text}`)).toEqual([
      'README.md:1:hello needle',
      'docs/guide.md:1:guide needle',
    ]);
    expect(await grepLocalRepoFiles(project, 'not-present', 'main')).toEqual({ commit: head, matches: [] });

    const calls = await shim.calls();
    expect(calls.length).toBeGreaterThan(0);
    expect(await shim.nonRemoteCalls()).toEqual(calls);
  });

  test('returns null for a missing mirror, ref, or path instead of an empty success', async () => {
    expect(await listLocalRepoFiles(project)).toBeNull();
    expect(await listLocalRepoDirectory(project)).toBeNull();
    expect(await grepLocalRepoFiles(project, 'needle')).toBeNull();

    await seedRepo();
    await warmMirror(project);
    expect(await listLocalRepoFiles(project, 'missing-branch')).toBeNull();
    expect(await listLocalRepoFiles(project, 'main', 'missing/path')).toBeNull();
    expect(await listLocalRepoDirectory(project, 'main', 'missing')).toBeNull();
    expect(await grepLocalRepoFiles(project, 'needle', 'missing-branch')).toBeNull();
  });

  test('returns null for a shallow mirror', async () => {
    await seedRepo();
    const repoPath = await warmMirror(project);
    await writeFile(join(repoPath, 'shallow'), `${await git(['rev-parse', 'main'], repoPath)}\n`);

    expect(await listLocalRepoFiles(project)).toBeNull();
    expect(await listLocalRepoDirectory(project)).toBeNull();
    expect(await grepLocalRepoFiles(project, 'needle')).toBeNull();
  });

  test('content search fails closed when a blob is missing from the local mirror', async () => {
    await seedRepo();
    const repoPath = await warmMirror(project);
    const shim = await installGitShim();
    const blob = await git(['rev-parse', 'main:docs/guide.md'], repoPath);
    await unlink(join(repoPath, 'objects', blob.slice(0, 2), blob.slice(2)));

    expect((await listLocalRepoFiles(project))?.files.map((file) => file.path)).toContain('docs/guide.md');
    expect(await grepLocalRepoFiles(project, 'needle', 'main')).toBeNull();
    expect((await shim.calls()).filter((line) => /^(?:fetch|clone|ls-remote)\b/.test(line))).toEqual([]);
  });

  test('archives a subtree from the local mirror without a remote command', async () => {
    await seedRepo();
    await warmMirror(project);
    const shim = await installGitShim();

    const stream = await archiveLocalRepoSubtree(project, 'main', 'docs');
    expect(stream).not.toBeNull();
    const bytes = new Uint8Array(await new Response(stream!).arrayBuffer());
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    const listing = Buffer.from(bytes).toString('latin1');
    expect(listing).toContain('guide.md');
    expect(listing).toContain('other.txt');
    expect(listing).not.toContain('README.md');

    const calls = await shim.calls();
    expect(calls.some((line) => line.startsWith('archive'))).toBe(true);
    expect(await shim.nonRemoteCalls()).toEqual(calls);
  });

  test('archive fails closed for a missing mirror, ref, path, or local blob', async () => {
    expect(await archiveLocalRepoSubtree(project, 'main', 'docs')).toBeNull();

    await seedRepo();
    const repoPath = await warmMirror(project);
    expect(await archiveLocalRepoSubtree(project, 'main', 'docs')).not.toBeNull();
    expect(await archiveLocalRepoSubtree(project, 'missing-branch', 'docs')).toBeNull();
    expect(await archiveLocalRepoSubtree(project, 'main', 'missing/path')).toBeNull();

    const shim = await installGitShim();
    const blob = await git(['rev-parse', 'main:docs/guide.md'], repoPath);
    await unlink(join(repoPath, 'objects', blob.slice(0, 2), blob.slice(2)));
    expect(await archiveLocalRepoSubtree(project, 'main', 'docs')).toBeNull();
    expect((await shim.calls()).filter((line) => /^(?:fetch|clone|ls-remote)\b/.test(line))).toEqual([]);
  });

  test('pages a local folder at its cursor commit and rejects a missing cursor commit', async () => {
    await seedRepo();
    await warmMirror(project);

    const first = await listLocalRepoDirectory(project, 'main', 'docs', { limit: 1 });
    expect(first?.entries).toEqual([{ path: 'docs/guide.md', type: 'file' }]);
    expect(first?.truncated).toBe(true);
    expect(first?.nextKey).toBe('docs/guide.md');

    const second = await listLocalRepoDirectory(project, 'main', 'docs', {
      limit: 1,
      after: { commit: first!.commit!, key: first!.nextKey! },
    });
    expect(second?.entries).toEqual([{ path: 'docs/other.txt', type: 'file' }]);
    expect(second?.truncated).toBe(false);

    expect(
      await listLocalRepoDirectory(project, 'main', 'docs', {
        after: { commit: 'f'.repeat(40), key: 'docs/guide.md' },
      }),
    ).toBeNull();
  });

  test('resolves a session branch from the local mirror without a remote command', async () => {
    await seedRepo();
    const repoPath = await warmMirror(project);
    const sessionId = crypto.randomUUID();
    const head = await git(['rev-parse', 'main'], repoPath);
    await git(['update-ref', `refs/heads/${sessionId}`, head], repoPath);
    const shim = await installGitShim();

    expect(await sessionReadRefLocal(project, sessionId)).toBe(sessionId);
    const calls = await shim.calls();
    expect(calls.some((line) => line.startsWith('rev-parse'))).toBe(true);
    expect(await shim.nonRemoteCalls()).toEqual(calls);
  });

  test('reads exact file bytes from the local mirror without a remote command', async () => {
    await seedRepo();
    const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x7f]);
    await writeFile(join(seedPath, 'logo.png'), binary);
    await git(['add', 'logo.png'], seedPath);
    await git(['commit', '-m', 'add binary'], seedPath);
    await git(['push', 'origin', 'main'], seedPath);
    await warmMirror(project);
    const shim = await installGitShim();

    expect(await readLocalRepoFileBytes(project, 'logo.png', 'main')).toEqual(binary);
    expect(await readLocalRepoFileBytes(project, 'docs/guide.md', 'main')).toEqual(Buffer.from('guide needle\n'));

    const calls = await shim.calls();
    expect(calls.length).toBeGreaterThan(0);
    expect(await shim.nonRemoteCalls()).toEqual(calls);
  });

  test('fails closed for a missing mirror, ref, path, or local blob', async () => {
    expect(await readLocalRepoFileBytes(project, 'README.md', 'main')).toBeNull();

    await seedRepo();
    const repoPath = await warmMirror(project);
    expect(await readLocalRepoFileBytes(project, 'README.md', 'missing-branch')).toBeNull();
    expect(await readLocalRepoFileBytes(project, 'missing/file.md', 'main')).toBeNull();
    await expect(readLocalRepoFileBytes(project, 'docs', 'main')).rejects.toBeInstanceOf(RepoFileNotFoundError);

    const shim = await installGitShim();
    const blob = await git(['rev-parse', 'main:README.md'], repoPath);
    await unlink(join(repoPath, 'objects', blob.slice(0, 2), blob.slice(2)));
    expect(await readLocalRepoFileBytes(project, 'README.md', 'main')).toBeNull();
    expect((await shim.calls()).filter((line) => /^(?:fetch|clone|ls-remote)\b/.test(line))).toEqual([]);
  });

  test('rejects a local blob over the file read limit', async () => {
    await seedRepo();
    await writeFile(join(seedPath, 'big.txt'), Buffer.alloc(64 * 1024 * 1024 + 1, 0x61));
    await git(['add', 'big.txt'], seedPath);
    await git(['commit', '-m', 'add oversized file'], seedPath);
    await git(['push', 'origin', 'main'], seedPath);
    await warmMirror(project);

    await expect(readLocalRepoFileBytes(project, 'big.txt', 'main')).rejects.toBeInstanceOf(RepoContentTooLargeError);
  });
});

describe('withFilesStaleMirrorFallback', () => {
  beforeEach(async () => {
    await seedRepo();
    await warmMirror(project);
  });

  test('serves the local mirror only when the explicit opt-in is set', async () => {
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    let localCalls = 0;
    const fallback = await withFilesStaleMirrorFallback(
      project,
      async () => {
        throw transientError();
      },
      async () => {
        localCalls += 1;
        return 'local';
      },
    );
    expect(fallback).toBe('local');
    expect(localCalls).toBe(1);

    delete process.env.KORTIX_GIT_ALLOW_STALE_MIRROR;
    await expect(
      withFilesStaleMirrorFallback(
        project,
        async () => {
          throw transientError();
        },
        async () => 'local',
      ),
    ).rejects.toMatchObject({ message: expect.stringContaining('503') });
  });

  test('does not fall back on a permanent authentication failure', async () => {
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    let localCalls = 0;
    const authError = new GitOperationError({
      kind: 'failed',
      message: "fatal: Authentication failed for 'https://github.com/example/repo.git/'",
      gitArgs: ['fetch'],
      stderr: "fatal: Authentication failed for 'https://github.com/example/repo.git/'",
      exitCode: 128,
    });
    await expect(
      withFilesStaleMirrorFallback(
        project,
        async () => {
          throw authError;
        },
        async () => {
          localCalls += 1;
          return 'local';
        },
      ),
    ).rejects.toBe(authError);
    expect(localCalls).toBe(0);
  });

  test('does not fall back without a usable local mirror', async () => {
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    const missingMirror = { ...project, projectId: `missing-${crypto.randomUUID()}` };
    let localCalls = 0;
    await expect(
      withFilesStaleMirrorFallback(
        missingMirror,
        async () => {
          throw transientError();
        },
        async () => {
          localCalls += 1;
          return 'local';
        },
      ),
    ).rejects.toMatchObject({ message: expect.stringContaining('503') });
    expect(localCalls).toBe(0);
  });

  test('keeps the original error when the local mirror cannot answer the request', async () => {
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    const original = transientError();
    await expect(
      withFilesStaleMirrorFallback(
        project,
        async () => {
          throw original;
        },
        async () => null,
      ),
    ).rejects.toBe(original);
  });

  test('serves local immediately during cooldown after a transient failure', async () => {
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    let primaryCalls = 0;
    let localCalls = 0;
    const primary = async () => {
      primaryCalls += 1;
      throw transientError();
    };
    const local = async () => {
      localCalls += 1;
      return `local-${localCalls}`;
    };

    expect(await withFilesStaleMirrorFallback(project, primary, local)).toBe('local-1');
    expect(await withFilesStaleMirrorFallback(project, primary, local)).toBe('local-2');
    expect(primaryCalls).toBe(1);
    expect(localCalls).toBe(2);
  });

  test('returns the local mirror after the wait deadline and avoids a second primary while it runs', async () => {
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    let primaryCalls = 0;
    let release!: () => void;
    const slowPrimary = () => {
      primaryCalls += 1;
      return new Promise<string>((resolve) => {
        release = () => resolve('primary');
      });
    };
    const local = async () => 'local';

    const first = await withFilesStaleMirrorFallback(project, slowPrimary, local, { waitMs: 20 });
    expect(first).toBe('local');
    expect(primaryCalls).toBe(1);

    expect(await withFilesStaleMirrorFallback(project, slowPrimary, local)).toBe('local');
    expect(primaryCalls).toBe(1);

    release();
    await Bun.sleep(5);
    expect(await withFilesStaleMirrorFallback(project, async () => 'primary-again', local)).toBe('primary-again');
  });

  test('concurrent requests keep their own primary result instead of sharing one request result', async () => {
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    let releaseFirst!: () => void;
    const firstPrimary = () =>
      new Promise<string>((resolve) => {
        releaseFirst = () => resolve('first');
      });
    const first = withFilesStaleMirrorFallback(project, firstPrimary, async () => 'first-local');
    const second = await withFilesStaleMirrorFallback(project, async () => 'second', async () => 'second-local');
    releaseFirst();
    expect(second).toBe('second');
    expect(await first).toBe('first');
  });
});
