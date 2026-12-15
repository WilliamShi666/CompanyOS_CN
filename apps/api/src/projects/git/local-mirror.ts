import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { childProcessEnv } from '../../config';
import { traceGitCall } from '../../lib/git-trace';
import { timeStage } from '../../lib/server-timing';

const execFileAsync = promisify(execFile);

/** One local-only fallback git command: local disk, never the remote. */
export const LOCAL_GIT_TIMEOUT_MS = 10_000;
export const LOCAL_GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

export type LocalGitResult = { stdout: string; stderr: string; exitCode: number | null };
export type LocalGitBufferResult = { stdout: Buffer; stderr: string; exitCode: number | null };

/**
 * Run one git command against the existing local bare mirror only.
 *
 * `runGit*` fault in missing objects through `ensureStoreObjects`; this helper
 * never does. `GIT_NO_LAZY_FETCH=1` blocks a partial store from contacting the
 * promisor remote, and no remote command is ever passed here.
 */
export async function runLocalMirrorGit(args: string[], repoPath: string): Promise<LocalGitResult> {
  try {
    traceGitCall(args, repoPath);
    const { stdout, stderr } = await timeStage('git', () =>
      execFileAsync('git', args, {
        cwd: repoPath,
        env: childProcessEnv({ GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' }),
        timeout: LOCAL_GIT_TIMEOUT_MS,
        maxBuffer: LOCAL_GIT_MAX_BUFFER_BYTES,
        windowsHide: true,
      }),
    );
    return { stdout: stdout.toString(), stderr: stderr.toString(), exitCode: 0 };
  } catch (error) {
    const err = error as { stdout?: string | Buffer; stderr?: string | Buffer; code?: string | number };
    return {
      stdout: err.stdout === undefined ? '' : String(err.stdout),
      stderr: err.stderr === undefined ? (error instanceof Error ? error.message : String(error)) : String(err.stderr),
      exitCode: typeof err.code === 'number' ? err.code : null,
    };
  }
}

/** Like {@link runLocalMirrorGit}, but stdout stays bytes for binary blobs. */
export async function runLocalMirrorGitBuffer(
  args: string[],
  repoPath: string,
  maxBufferBytes: number = LOCAL_GIT_MAX_BUFFER_BYTES,
): Promise<LocalGitBufferResult> {
  try {
    traceGitCall(args, repoPath);
    const { stdout, stderr } = await timeStage('git', () =>
      execFileAsync('git', args, {
        cwd: repoPath,
        env: childProcessEnv({ GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' }),
        timeout: LOCAL_GIT_TIMEOUT_MS,
        maxBuffer: maxBufferBytes,
        encoding: 'buffer',
        windowsHide: true,
      }),
    );
    return { stdout, stderr: stderr.toString(), exitCode: 0 };
  } catch (error) {
    const err = error as { stdout?: string | Buffer; stderr?: string | Buffer; code?: string | number };
    const stderr = err.stderr === undefined ? (error instanceof Error ? error.message : String(error)) : err.stderr.toString();
    return {
      stdout: err.stdout === undefined ? Buffer.alloc(0) : Buffer.isBuffer(err.stdout) ? err.stdout : Buffer.from(err.stdout),
      stderr,
      exitCode: typeof err.code === 'number' ? err.code : null,
    };
  }
}
