import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { refreshMirror } from '../projects/git/mirror';
import type { GitBackedProject } from '../projects/git/types';
import { askUpstream, sharedBaseTip, type BaseTipStore } from './base-tip';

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
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

async function git(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await exec('git', args, { cwd });
  return stdout.trim();
}

async function seedRepo(): Promise<string> {
  await git(['init', '--bare', remotePath]);
  await mkdir(seedPath, { recursive: true });
  await git(['init', '--initial-branch=main', seedPath]);
  await git(['config', 'user.name', 'Kortix Test'], seedPath);
  await git(['config', 'user.email', 'test@kortix.invalid'], seedPath);
  await writeFile(join(seedPath, 'kortix.yaml'), 'default_agent: worker\nagents:\n  worker:\n    tools: all\n');
  await git(['add', '.'], seedPath);
  await git(['commit', '-m', 'seed'], seedPath);
  await git(['remote', 'add', 'origin', remotePath], seedPath);
  await git(['push', 'origin', 'main'], seedPath);
  await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], remotePath);
  return git(['rev-parse', 'HEAD'], seedPath);
}

async function pushCommit(): Promise<void> {
  await writeFile(join(seedPath, 'kortix.yaml'), 'default_agent: worker\nagents:\n  worker:\n    tools: none\n');
  await git(['add', 'kortix.yaml'], seedPath);
  await git(['commit', '-m', 'upstream move'], seedPath);
  await git(['push', 'origin', 'main'], seedPath);
}

async function installGitFailure(
  stderr: string,
  commands: readonly string[] = ['fetch'],
): Promise<() => Promise<number>> {
  const binDir = join(root, 'bin');
  const countPath = join(root, 'command-count');
  const errorPath = join(root, 'command-error.txt');
  await mkdir(binDir, { recursive: true });
  await writeFile(countPath, '0');
  await writeFile(errorPath, stderr);
  const shimPath = join(binDir, 'git');
  await writeFile(
    shimPath,
    `#!/bin/sh
case "$1" in
  ${commands.join('|')})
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

beforeEach(async () => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  root = await mkdtemp(join(tmpdir(), 'kortix-base-tip-stale-'));
  remotePath = join(root, 'remote.git');
  seedPath = join(root, 'seed');
  process.env.KORTIX_GIT_CACHE_DIR = join(root, 'git-cache');
  process.env.KORTIX_GIT_REFRESH_INTERVAL_MS = '0';
  process.env.KORTIX_GIT_REF_FETCH_TIMEOUT_MS = '1000';
  delete process.env.KORTIX_GIT_ALLOW_STALE_MIRROR;
  project = {
    projectId: `base-tip-stale-${crypto.randomUUID()}`,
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

describe('askUpstream with the stale-mirror opt-in', () => {
  test('sharedBaseTip resolves the local tip quickly on a transient fetch failure', async () => {
    const seedSha = await seedRepo();
    await refreshMirror(project, true);
    await pushCommit();
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    const fetchAttempts = await installGitFailure(TRANSIENT_STDERR);
    const recorded: string[] = [];
    const store: BaseTipStore = {
      claim: async () => ({ won: new Date(0) }),
      record: async (_projectId, _ref, _claimedAt, tip) => {
        if (tip) recorded.push(tip);
      },
    };

    const startedAt = Date.now();
    const tip = await sharedBaseTip(project, 'main', {
      store,
      ask: askUpstream,
      now: () => new Date(),
      intervalMs: () => 60_000,
    });

    expect(tip).toBe(seedSha);
    expect(recorded).toEqual([seedSha]);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(await fetchAttempts()).toBe(1);
  });

  test('a permanent auth failure is not papered over by the local mirror', async () => {
    await seedRepo();
    await refreshMirror(project, true);
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    const fetchAttempts = await installGitFailure(AUTH_STDERR);

    await expect(askUpstream(project, 'main')).rejects.toThrow();
    expect(await fetchAttempts()).toBe(1);
  });

  test('a branch the local mirror does not hold is not answered from stale data', async () => {
    await seedRepo();
    await refreshMirror(project, true);
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    const fetchAttempts = await installGitFailure(TRANSIENT_STDERR);

    await expect(askUpstream(project, 'missing')).rejects.toThrow();
    expect(await fetchAttempts()).toBe(1);
  });

  test('a missing local mirror does not fabricate a stale tip', async () => {
    await seedRepo();
    process.env.KORTIX_GIT_ALLOW_STALE_MIRROR = '1';
    const fetchAttempts = await installGitFailure(AUTH_STDERR, ['clone', 'fetch']);

    await expect(askUpstream(project, 'main')).rejects.toThrow();
    expect(await fetchAttempts()).toBe(1);
  });

  test('without the opt-in the upstream still fails through the branch then full fetch path', async () => {
    await seedRepo();
    await refreshMirror(project, true);
    const fetchAttempts = await installGitFailure(AUTH_STDERR);

    await expect(askUpstream(project, 'main')).rejects.toThrow();
    expect(await fetchAttempts()).toBe(2);
  });
});
