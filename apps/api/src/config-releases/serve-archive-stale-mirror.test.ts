/**
 * `serveConfigArchive` with a real project mirror and a slow upstream.
 *
 * The route opts into stale mirror reads and bounds each refresh. A store miss
 * with a warm mirror must still answer from that mirror before the API's 25 s
 * processing deadline; an unknown tree must fail fast as a retryable git
 * error, not wait out the mirror's default fetch bounds.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { runWithContext } from '../lib/request-context';
import {
  allowStaleMirrorReads,
  invalidateProjectMirror,
  isTransientGitMirrorError,
  refFetchTimeoutMs,
  refreshMirror,
} from '../projects/git/mirror';
import type { GitBackedProject } from '../projects/git/types';
import { MemoryConfigArchiveStore } from './__tests__/fakes';
import { serveConfigArchive } from './serve-archive';

const exec = promisify(execFile);

const ENV_KEYS = [
  'KORTIX_GIT_CACHE_DIR',
  'KORTIX_GIT_REFRESH_INTERVAL_MS',
  'KORTIX_GIT_VIEW_FETCH_TIMEOUT_MS',
  'KORTIX_GIT_VIEW_MAX_STALE_MS',
  'KORTIX_GIT_REF_FETCH_TIMEOUT_MS',
  'PATH',
] as const;

let root = '';
let remotePath = '';
let seedPath = '';
let project: GitBackedProject;
let treeId = '';
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await exec('git', args, { cwd });
  return stdout.trim();
}

/** Make every `git fetch` hang for two seconds, then fail. Other git commands run normally. */
async function installSlowFetchShim(): Promise<void> {
  const realGit = (await exec('which', ['git'])).stdout.trim();
  const binDir = join(root, 'bin');
  await mkdir(binDir, { recursive: true });
  const shimPath = join(binDir, 'git');
  await writeFile(
    shimPath,
    `#!/bin/sh
case "$1" in
  fetch)
    sleep 2
    exit 128
    ;;
esac
exec "${realGit}" "$@"
`,
  );
  await chmod(shimPath, 0o755);
  process.env.PATH = `${binDir}:${savedEnv.PATH ?? ''}`;
}

function archiveCallbacks(project: GitBackedProject) {
  const opts = {
    fullFetchTimeoutMs: refFetchTimeoutMs(),
    fullFetchMaxAttempts: 1,
    skipEnsureTrees: true,
  };
  return {
    mirror: () => refreshMirror(project, false, opts),
    forced: () => refreshMirror(project, true, opts),
  };
}

function serve(project: GitBackedProject, tree: string): Promise<Response> {
  const callbacks = archiveCallbacks(project);
  return runWithContext('GET', `/v1/projects/${project.projectId}/config-archives/${tree}`, () => {
    allowStaleMirrorReads();
    return serveConfigArchive(project, tree, callbacks.mirror, callbacks.forced, {
      store: new MemoryConfigArchiveStore(),
      publicOverride: null,
    });
  });
}

beforeEach(async () => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  root = await mkdtemp(join(tmpdir(), 'kortix-serve-archive-stale-'));
  remotePath = join(root, 'remote.git');
  seedPath = join(root, 'seed');
  process.env.KORTIX_GIT_CACHE_DIR = join(root, 'git-cache');
  process.env.KORTIX_GIT_REFRESH_INTERVAL_MS = '0';
  process.env.KORTIX_GIT_VIEW_FETCH_TIMEOUT_MS = '150';
  process.env.KORTIX_GIT_VIEW_MAX_STALE_MS = '1';
  process.env.KORTIX_GIT_REF_FETCH_TIMEOUT_MS = '150';

  await git(['init', '--bare', remotePath], root);
  await mkdir(seedPath, { recursive: true });
  await git(['init', '--initial-branch=main'], seedPath);
  await git(['config', 'user.name', 'Kortix Test'], seedPath);
  await git(['config', 'user.email', 'test@kortix.invalid'], seedPath);
  await mkdir(join(seedPath, 'config'), { recursive: true });
  await writeFile(join(seedPath, 'config/settings.json'), '{}\n');
  await git(['add', '.'], seedPath);
  await git(['commit', '-m', 'seed'], seedPath);
  await git(['remote', 'add', 'origin', remotePath], seedPath);
  await git(['push', 'origin', 'main'], seedPath);
  await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], remotePath);
  treeId = await git(['rev-parse', 'HEAD:config'], seedPath);

  project = {
    projectId: crypto.randomUUID(),
    repoUrl: remotePath,
    defaultBranch: 'main',
    manifestPath: 'kortix.yaml',
    gitAuthToken: 'local-test',
  };

  // Warm the mirror, then age it past the view staleness bound.
  await refreshMirror(project, true);
  await new Promise((resolve) => setTimeout(resolve, 5));
  invalidateProjectMirror(project.projectId);
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(root, { recursive: true, force: true });
});

describe('serveConfigArchive on a slow upstream', () => {
  test('a warm mirror still serves its archive within the request budget', async () => {
    await installSlowFetchShim();

    const startedAt = Date.now();
    const response = await serve(project, treeId);
    const elapsedMs = Date.now() - startedAt;

    expect(response.status).toBe(200);
    expect(response.headers.get('x-kortix-config-archive-source')).toBe('mirror');
    expect(elapsedMs).toBeLessThan(2_000);
  });

  test('a tree the warm mirror lacks fails fast as a retryable git error', async () => {
    await installSlowFetchShim();

    const startedAt = Date.now();
    const error = await serve(project, 'e'.repeat(40)).then(
      () => null,
      (caught: unknown) => caught,
    );
    const elapsedMs = Date.now() - startedAt;

    expect(error).not.toBeNull();
    expect(isTransientGitMirrorError(error)).toBe(true);
    expect(elapsedMs).toBeLessThan(2_000);
  });
});
