import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { config } from '../../config';
import type { ObjectRule } from '../../iam';
import type { ScopedRequest } from './project-resources';

const exec = promisify(execFile);

const realGit = (() => {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    const candidate = join(dir, 'git');
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('real git not found on PATH');
})();

let agentRule: ObjectRule = { usable: () => true, everyUsable: true };
let skillRule: ObjectRule = { usable: () => true, everyUsable: true };

const realIam = await import('../../iam');
mock.module('../../iam', () => ({
  ...realIam,
  objectRuleFor: async (_actor: unknown, _projectId: string, type: 'agent' | 'skill') => (type === 'agent' ? agentRule : skillRule),
}));

const { refreshMirror } = await import('../git/mirror');
const { resourceDenierAtRefLocal } = await import('./project-resources');

interface TestProject {
  projectId: string;
  repoUrl: string;
  defaultBranch: string;
  manifestPath: string;
  gitAuthToken: string;
}

let root = '';
let remotePath = '';
let seedPath = '';
let previousCacheDir: string | undefined;
let previousPath: string | undefined;
let previousObjectStore: typeof config.KORTIX_GIT_OBJECT_STORE;

async function git(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await exec('git', args, { cwd });
  return stdout.trim();
}

async function initRepo(files: Record<string, string>): Promise<{ project: TestProject; commit: string }> {
  root = await mkdtemp(join(tmpdir(), 'kortix-local-scope-'));
  remotePath = join(root, 'remote.git');
  seedPath = join(root, 'seed');
  await git(['init', '--bare', remotePath]);
  await mkdir(seedPath, { recursive: true });
  await git(['init', '--initial-branch=main', seedPath]);
  await git(['config', 'user.name', 'Kortix Test'], seedPath);
  await git(['config', 'user.email', 'test@kortix.invalid'], seedPath);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(seedPath, path, '..'), { recursive: true });
    await writeFile(join(seedPath, path), content);
  }
  await git(['add', '.'], seedPath);
  await git(['commit', '-m', 'seed'], seedPath);
  await git(['remote', 'add', 'origin', remotePath], seedPath);
  await git(['push', 'origin', 'main'], seedPath);
  await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], remotePath);
  const project: TestProject = {
    projectId: `local-scope-${crypto.randomUUID()}`,
    repoUrl: remotePath,
    defaultBranch: 'main',
    manifestPath: 'kortix.yaml',
    gitAuthToken: 'synthetic',
  };
  await refreshMirror(project, true);
  return { project, commit: await git(['rev-parse', 'main'], remotePath) };
}

async function commitFiles(files: Record<string, string>, message: string): Promise<string> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(seedPath, path, '..'), { recursive: true });
    await writeFile(join(seedPath, path), content);
  }
  await git(['add', '.'], seedPath);
  await git(['commit', '-m', message], seedPath);
  await git(['push', 'origin', 'main'], seedPath);
  return git(['rev-parse', 'main'], remotePath);
}

async function installNoRemoteGitShim(): Promise<() => Promise<string[]>> {
  const binDir = join(root, 'bin');
  const logPath = join(root, 'git-calls.log');
  await mkdir(binDir, { recursive: true });
  await writeFile(logPath, '');
  const shimPath = join(binDir, 'git');
  await writeFile(
    shimPath,
    `#!/bin/sh
printf '%s\\n' "$*" >> "${logPath}"
case "$1" in
  fetch|clone|ls-remote|push|pull|remote) exit 97 ;;
esac
exec "${realGit}" "$@"
`,
  );
  await chmod(shimPath, 0o755);
  process.env.PATH = `${binDir}:${previousPath ?? ''}`;
  const calls = async () => (await readFile(logPath, 'utf8')).split('\n').filter(Boolean);
  return async () => {
    const lines = await calls();
    expect(lines.filter((line) => /^(?:fetch|clone|ls-remote|push|pull|remote)\b/.test(line))).toEqual([]);
    return lines;
  };
}

function restrictScope(): void {
  agentRule = { usable: (id) => id !== 'hidden', everyUsable: false };
  skillRule = { usable: (id) => id !== 'hidden-skill', everyUsable: false };
}

function context(project: TestProject): ScopedRequest {
  return { actor: {} as never, projectId: project.projectId, row: project as never };
}

beforeEach(() => {
  previousCacheDir = process.env.KORTIX_GIT_CACHE_DIR;
  previousPath = process.env.PATH;
  previousObjectStore = config.KORTIX_GIT_OBJECT_STORE;
  process.env.KORTIX_GIT_CACHE_DIR = join(tmpdir(), `kortix-local-scope-cache-${crypto.randomUUID()}`);
  config.KORTIX_GIT_OBJECT_STORE = 'full';
  agentRule = { usable: () => true, everyUsable: true };
  skillRule = { usable: () => true, everyUsable: true };
});

afterEach(async () => {
  config.KORTIX_GIT_OBJECT_STORE = previousObjectStore;
  if (previousCacheDir === undefined) delete process.env.KORTIX_GIT_CACHE_DIR;
  else process.env.KORTIX_GIT_CACHE_DIR = previousCacheDir;
  if (previousPath === undefined) delete process.env.PATH;
  else process.env.PATH = previousPath;
  if (root) {
    await rm(root, { recursive: true, force: true });
    root = '';
  }
});

describe('local-only resource scope', () => {
  test('reads the manifest and imported declarations from the local mirror without remote commands', async () => {
    const { project, commit } = await initRepo({
      'kortix.yaml': 'default_agent: visible\nimports: [team.yaml]\n',
      'team.yaml': [
        'agents:',
        '  visible:',
        '    prompt_file: agents/visible.md',
        '  hidden:',
        '    prompt_file: agents/hidden.md',
        'skills:',
        '  hidden-skill: skills/hidden-skill',
        '',
      ].join('\n'),
      'agents/visible.md': 'visible\n',
      'agents/hidden.md': 'hidden\n',
      'skills/hidden-skill/SKILL.md': 'hidden skill\n',
    });
    restrictScope();
    const assertNoRemote = await installNoRemoteGitShim();

    const denier = await resourceDenierAtRefLocal(context(project), commit);
    expect(denier?.isDenied('agents/hidden.md')).toBe(true);
    expect(denier?.isDenied('agents/visible.md')).toBe(false);
    expect(denier?.isDenied('skills/hidden-skill/SKILL.md')).toBe(true);
    expect((await assertNoRemote()).length).toBeGreaterThan(0);
  });

  test('keeps an older commit’s denied paths when both the head and that commit are read locally', async () => {
    const oldManifest = [
      'default_agent: visible',
      'agents:',
      '  visible:',
      '    prompt_file: agents/visible.md',
      '  hidden:',
      '    prompt_file: agents/old.md',
      '',
    ].join('\n');
    const newManifest = oldManifest.replace('agents/old.md', 'agents/new.md');
    const { project } = await initRepo({
      'kortix.yaml': oldManifest,
      'agents/visible.md': 'visible\n',
      'agents/old.md': 'old hidden\n',
    });
    const oldCommit = await git(['rev-parse', 'main'], remotePath);
    const headCommit = await commitFiles(
      {
        'kortix.yaml': newManifest,
        'agents/new.md': 'new hidden\n',
      },
      'move hidden prompt',
    );
    await refreshMirror(project, true);
    restrictScope();
    const assertNoRemote = await installNoRemoteGitShim();

    const headOnly = await resourceDenierAtRefLocal(context(project), headCommit);
    expect(headOnly?.isDenied('agents/new.md')).toBe(true);
    expect(headOnly?.isDenied('agents/old.md')).toBe(false);

    const history = await resourceDenierAtRefLocal(context(project), async () => [headCommit, oldCommit]);
    expect(history?.isDenied('agents/new.md')).toBe(true);
    expect(history?.isDenied('agents/old.md')).toBe(true);
    await assertNoRemote();
  });

  test('fails closed when the local manifest blob is missing', async () => {
    const { project, commit } = await initRepo({
      'kortix.yaml': 'default_agent: visible\nagents:\n  hidden:\n    prompt_file: agents/hidden.md\n',
      'README.md': 'readme\n',
      'agents/hidden.md': 'hidden\n',
    });
    restrictScope();
    const manifestBlob = await git(['rev-parse', 'main:kortix.yaml'], remotePath);
    const repoPath = await refreshMirror(project, false);
    await unlink(join(repoPath, 'objects', manifestBlob.slice(0, 2), manifestBlob.slice(2)));

    const denier = await resourceDenierAtRefLocal(context(project), commit);
    expect(denier?.isDenied('agents/hidden.md')).toBe(true);
    expect(denier?.isDenied('README.md')).toBe(true);
    expect(denier?.isDenied('kortix.yaml')).toBe(false);
  });
});
