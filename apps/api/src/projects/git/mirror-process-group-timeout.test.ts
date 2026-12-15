import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runGit } from './mirror';

const REAL_GIT = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
const ORIGINAL_PATH = process.env.PATH ?? '';
const tempRoots: string[] = [];

afterEach(async () => {
  process.env.PATH = ORIGINAL_PATH;
  while (tempRoots.length > 0) {
    await rm(tempRoots.pop()!, { recursive: true, force: true });
  }
});

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('git process-group timeout', () => {
  test('a timed-out git also kills the remote helper it started', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kortix-git-timeout-tree-'));
    tempRoots.push(root);
    const shimDir = join(root, 'shim');
    const pidFile = join(root, 'helper.pid');
    await mkdir(shimDir, { recursive: true });
    await writeFile(
      join(shimDir, 'git'),
      `#!/bin/sh
if [ "$1" = "fetch" ]; then
  sleep 30 &
  helper=$!
  echo "$helper" > "${pidFile}"
  wait "$helper"
fi
exec "${REAL_GIT}" "$@"
`,
    );
    await chmod(join(shimDir, 'git'), 0o755);
    process.env.PATH = `${shimDir}:${ORIGINAL_PATH}`;

    const failure = await runGit(['fetch'], undefined, false, undefined, undefined, undefined, 50).catch((error) => error);
    expect(failure).toBeInstanceOf(Error);

    const helperPid = Number((await readFile(pidFile, 'utf8')).trim());
    expect(Number.isInteger(helperPid)).toBe(true);
    for (let i = 0; i < 50 && isRunning(helperPid); i += 1) await Bun.sleep(10);
    expect(isRunning(helperPid)).toBe(false);
  });
});
