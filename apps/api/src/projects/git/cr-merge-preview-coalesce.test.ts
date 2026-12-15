/**
 * BUG-01 regression tests: opening a Change Request in `/review` fires
 * `GET .../diff` (`getBranchDiff`) and `GET .../merge-preview` (`previewMerge`)
 * concurrently. Without ref-scoped lock coalescing in `lockedRefreshMirror`,
 * `previewMerge` waits for `getBranchDiff`'s entire remote fetch and then runs
 * a second identical remote fetch serially, keeping `/review` stuck on
 * `Checking…` well after the diff finishes rendering.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { getBranchDiff, previewMerge } from './merge';
import { invalidateProjectMirror } from './mirror';
import type { GitBackedProject } from './types';

const exec = promisify(execFile);
const REAL_GIT = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
const ORIGINAL_PATH = process.env.PATH ?? '';
const ORIGINAL_CACHE_DIR = process.env.KORTIX_GIT_CACHE_DIR;
const ORIGINAL_REF_FETCH_TIMEOUT = process.env.KORTIX_GIT_REF_FETCH_TIMEOUT_MS;

const tempRoots: string[] = [];

afterEach(async () => {
  process.env.PATH = ORIGINAL_PATH;
  if (ORIGINAL_CACHE_DIR === undefined) delete process.env.KORTIX_GIT_CACHE_DIR;
  else process.env.KORTIX_GIT_CACHE_DIR = ORIGINAL_CACHE_DIR;
  if (ORIGINAL_REF_FETCH_TIMEOUT === undefined) delete process.env.KORTIX_GIT_REF_FETCH_TIMEOUT_MS;
  else process.env.KORTIX_GIT_REF_FETCH_TIMEOUT_MS = ORIGINAL_REF_FETCH_TIMEOUT;
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function createRepoFixture() {
  const root = await mkdtemp(join(tmpdir(), 'kortix-cr-preview-coalesce-'));
  tempRoots.push(root);
  process.env.KORTIX_GIT_CACHE_DIR = join(root, 'git-cache');

  const upstream = join(root, 'upstream.git');
  const work = join(root, 'work');
  const shimDir = join(root, 'shim');
  const logFile = join(root, 'fetch-calls.log');

  await exec(REAL_GIT, ['init', '--bare', '--initial-branch=main', upstream]);
  await exec(REAL_GIT, ['clone', upstream, work]);
  await exec(REAL_GIT, ['-C', work, 'config', 'user.email', 'test@kortix.invalid']);
  await exec(REAL_GIT, ['-C', work, 'config', 'user.name', 'Test']);

  const commitFiles = async (branch: string, from: string | null, files: Record<string, string>, msg: string) => {
    if (from) {
      await exec(REAL_GIT, ['-C', work, 'checkout', '-B', branch, from]);
    }
    for (const [rel, content] of Object.entries(files)) {
      const full = join(work, rel);
      await mkdir(join(full, '..'), { recursive: true });
      await writeFile(full, content);
    }
    await exec(REAL_GIT, ['-C', work, 'add', '.']);
    await exec(REAL_GIT, ['-C', work, 'commit', '-m', msg]);
    await exec(REAL_GIT, ['-C', work, 'push', '-u', 'origin', branch]);
    const { stdout } = await exec(REAL_GIT, ['-C', work, 'rev-parse', 'HEAD']);
    return stdout.trim();
  };

  await commitFiles('main', null, { 'kortix.yaml': 'version: 1\nagents: {}\n' }, 'seed main');
  await commitFiles(
    'app-cr',
    'main',
    {
      'kortix.yaml': 'version: 1\nagents: {}\napps:\n  ops-dashboard:\n    dockerfile: apps/ops-dashboard/Dockerfile\n',
      'apps/ops-dashboard/Dockerfile': 'FROM node:22-alpine\nCMD ["node", "server.js"]\n',
      'apps/ops-dashboard/server.js': 'console.log("ops");\n',
    },
    'Add ops-dashboard App',
  );

  const project: GitBackedProject = {
    projectId: `coalesce-${crypto.randomUUID()}`,
    repoUrl: upstream,
    defaultBranch: 'main',
    manifestPath: 'kortix.yaml',
    gitAuthToken: 'synthetic-token',
  };

  // Warm the mirror once (normal workspace state after earlier CRs merged).
  await getBranchDiff(project, 'main', 'app-cr');

  const installFetchShim = async (sleepSec = 0.15) => {
    await mkdir(shimDir, { recursive: true });
    await writeFile(logFile, '');
    await writeFile(
      join(shimDir, 'git'),
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "fetch" ]; then
    echo "$*" >> "${logFile}"
    sleep ${sleepSec}
    break
  fi
done
exec "${REAL_GIT}" "$@"
`,
    );
    await chmod(join(shimDir, 'git'), 0o755);
    process.env.PATH = `${shimDir}:${ORIGINAL_PATH}`;
  };

  const readFetchLogs = async () =>
    (await readFile(logFile, 'utf8').catch(() => ''))
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

  return { root, upstream, project, commitFiles, installFetchShim, readFetchLogs };
}

describe('concurrent diff + merge-preview mirror coalescing (BUG-01)', () => {
  test('concurrent getBranchDiff and previewMerge on an App CR share one remote git fetch', async () => {
    const fx = await createRepoFixture();
    invalidateProjectMirror(fx.project.projectId);
    await fx.installFetchShim(0.15);

    const [diff, preview] = await Promise.all([
      getBranchDiff(fx.project, 'main', 'app-cr'),
      previewMerge(fx.project, 'main', 'app-cr'),
    ]);

    expect(diff.files_changed).toBe(3);
    expect(preview.can_merge).toBe(true);
    expect(preview.can_fast_forward).toBe(true);
    expect(preview.conflicts).toEqual([]);

    const fetches = await fx.readFetchLogs();
    expect(fetches.length).toBe(1);
  });

  test('concurrent getBranchDiff and previewMerge still coalesce when baseRef is already tip-proven', async () => {
    const fx = await createRepoFixture();
    // Base ref `main` is already tip-proven from the warm fixture setup above.
    await fx.installFetchShim(0.15);

    const [diff, preview] = await Promise.all([
      getBranchDiff(fx.project, 'main', 'app-cr'),
      previewMerge(fx.project, 'main', 'app-cr'),
    ]);

    expect(diff.files_changed).toBe(3);
    expect(preview.can_merge).toBe(true);

    const fetches = await fx.readFetchLogs();
    expect(fetches.length).toBe(1);
  });

  test('concurrent fetch of a different branch does NOT suppress previewMerge fetching its own head', async () => {
    const fx = await createRepoFixture();
    await fx.commitFiles('other-cr', 'main', { 'other.txt': 'other\n' }, 'other branch');
    invalidateProjectMirror(fx.project.projectId);
    await fx.installFetchShim(0.1);

    const [otherDiff, appPreview] = await Promise.all([
      getBranchDiff(fx.project, 'main', 'other-cr'),
      previewMerge(fx.project, 'main', 'app-cr'),
    ]);

    expect(otherDiff.files_changed).toBe(1);
    expect(appPreview.can_merge).toBe(true);
    const fetches = await fx.readFetchLogs();
    expect(fetches.length).toBe(2);
  });

  test('sequential previewMerge still fetches fresh after a new upstream push', async () => {
    const fx = await createRepoFixture();
    const first = await previewMerge(fx.project, 'main', 'app-cr');
    const newSha = await fx.commitFiles(
      'app-cr',
      'app-cr',
      { 'apps/ops-dashboard/extra.js': 'export const ok = true;\n' },
      'follow-up push',
    );
    const second = await previewMerge(fx.project, 'main', 'app-cr');
    expect(first.head_sha).not.toBe(newSha);
    expect(second.head_sha).toBe(newSha);
    expect(second.can_merge).toBe(true);
  });

  test('a hanging branch fetch falls back to warm refs without a full fetch', async () => {
    const fx = await createRepoFixture();
    process.env.KORTIX_GIT_REF_FETCH_TIMEOUT_MS = '50';
    await fx.installFetchShim(1.5);

    const startedAt = Date.now();
    const [diff, preview] = await Promise.all([
      getBranchDiff(fx.project, 'main', 'app-cr'),
      previewMerge(fx.project, 'main', 'app-cr'),
    ]);
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(1000);
    expect(diff.files_changed).toBe(3);
    expect(preview.can_merge).toBe(true);
    expect(preview.can_fast_forward).toBe(true);

    const fetches = await fx.readFetchLogs();
    expect(fetches.length).toBe(1);
    expect(fetches[0]).toContain('refs/heads/app-cr');
    expect(fetches[0]).not.toContain('--prune');
  });

  test('a forced ref-scoped previewMerge runs its own fetch if a concurrent caller fails with bad access', async () => {
    const fx = await createRepoFixture();
    invalidateProjectMirror(fx.project.projectId);
    await fx.installFetchShim(0.05);

    const badProject: GitBackedProject = {
      ...fx.project,
      repoUrl: join(fx.root, 'missing-remote.git'),
    };
    const [badResult, goodPreview] = await Promise.allSettled([
      getBranchDiff(badProject, 'main', 'app-cr'),
      previewMerge(fx.project, 'main', 'app-cr'),
    ]);

    expect(badResult.status).toBe('rejected');
    expect(goodPreview.status).toBe('fulfilled');
    if (goodPreview.status === 'fulfilled') {
      expect(goodPreview.value.can_merge).toBe(true);
    }
  });
});
