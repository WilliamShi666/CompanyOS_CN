/**
 * Read-only local-mirror fallback for git smart-HTTP clone/fetch.
 *
 * Enabled by `KORTIX_GIT_ALLOW_STALE_MIRROR` (the same opt-in used by the file
 * and manifest mirror reads). Only `git-upload-pack` traffic (ref discovery
 * with `service=git-upload-pack` and POST `/git-upload-pack`) can fall back.
 * `git-receive-pack` (push) never does: a stale mirror must not accept a write.
 */
import { execFile, spawn } from 'node:child_process';
import { childProcessEnv } from '../config';
import {
  localProjectMirrorPath,
  refFetchTimeoutMs,
  staleMirrorManifestFallbackEnabled,
  type GitBackedProject,
} from '../projects/surface';
import { isTransientUpstreamError } from './upstream';

type MirrorProject = Pick<GitBackedProject, 'projectId' | 'repoUrl' | 'defaultBranch' | 'manifestPath'>;

/** pkt-line `# service=git-upload-pack\n` followed by a flush, for protocol v0/v1. */
const SERVICE_ADVERTISEMENT = Buffer.from('001e# service=git-upload-pack\n0000', 'latin1');
const MAX_ADVERTISEMENT_BYTES = 64 * 1024 * 1024;
/** A pkt-line negotiation body (wants/haves) is small; this is only a safety bound. */
export const MAX_LOCAL_UPLOAD_PACK_REQUEST_BYTES = 64 * 1024 * 1024;
const LOCAL_GIT_TIMEOUT_MS = 10_000;

const LOCAL_RESPONSE_HEADERS = {
  'cache-control': 'no-cache, max-age=0, must-revalidate',
  pragma: 'no-cache',
  expires: 'Fri, 01 Jan 1980 00:00:00 GMT',
} as const;

const FALLBACK_UPSTREAM_ERROR_RE =
  /ECONNREFUSED|EHOSTUNREACH|EHOSTDOWN|ENETUNREACH|ECONNABORTED|CONNECT_TIMEOUT|ConnectionRefused|Unable to connect|The operation was aborted|AbortError|TimeoutError|connection closed|connection reset/i;

/** When the opt-in is on, how long one upstream read attempt may wait before the local fallback. */
export function localFallbackFetchTimeoutMs(): number {
  return refFetchTimeoutMs();
}

export function localReadFallbackEnabled(suffix: string, search: string): boolean {
  if (!staleMirrorManifestFallbackEnabled()) return false;
  if (suffix === '/git-upload-pack') return true;
  if (suffix !== '/info/refs') return false;
  return new URLSearchParams(search).get('service') === 'git-upload-pack';
}

/** The local bare mirror for a project, or null when absent, shallow, or the opt-in is off. */
export function localMirrorForProject(project: MirrorProject): string | null {
  if (!staleMirrorManifestFallbackEnabled()) return null;
  const gitProject: GitBackedProject = {
    projectId: project.projectId,
    repoUrl: project.repoUrl,
    defaultBranch: project.defaultBranch,
    manifestPath: project.manifestPath,
  };
  return localProjectMirrorPath(gitProject);
}

/** Accept the git protocol header only in its documented colon-separated token form. */
export function gitProtocolFromHeader(value: string | undefined | null): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return /^[A-Za-z0-9=:._/-]{1,128}$/.test(trimmed) ? trimmed : undefined;
}

export function isProtocolV2(protocol: string | undefined): boolean {
  return !!protocol && protocol.split(':').includes('version=2');
}

/** A network failure or our bounded timeout; permanent HTTP/auth/DB errors never reach this. */
export function isFallbackWorthyUpstreamError(err: unknown, timedOut = false): boolean {
  if (timedOut) return true;
  if (isTransientUpstreamError(err)) return true;
  const code =
    err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
  const message = err instanceof Error ? err.message : String(err);
  return FALLBACK_UPSTREAM_ERROR_RE.test(`${code} ${message}`);
}

export async function readBoundedRequestBody(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function localGitEnv(protocol: string | undefined): NodeJS.ProcessEnv {
  return childProcessEnv({
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1',
    ...(protocol ? { GIT_PROTOCOL: protocol } : {}),
  });
}

function execGitBuffer(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        env,
        encoding: 'buffer',
        maxBuffer: MAX_ADVERTISEMENT_BYTES,
        timeout: LOCAL_GIT_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      },
    );
  });
}

/**
 * Serve ref discovery from the existing local bare mirror.
 *
 * Protocol v2 returns the capability advertisement directly. Protocol v0/v1
 * requires the `# service=git-upload-pack` pkt-line and flush first, matching
 * `git http-backend`.
 */
export async function serveLocalInfoRefs(project: MirrorProject, protocol: string | undefined): Promise<Response | null> {
  const repoPath = localMirrorForProject(project);
  if (!repoPath) return null;
  let advertisement: Buffer;
  try {
    advertisement = await execGitBuffer(
      ['upload-pack', '--stateless-rpc', '--advertise-refs', repoPath],
      repoPath,
      localGitEnv(protocol),
    );
  } catch {
    return null;
  }
  if (advertisement.byteLength === 0) return null;
  const body = isProtocolV2(protocol) ? advertisement : Buffer.concat([SERVICE_ADVERTISEMENT, advertisement]);
  return new Response(new Uint8Array(body), {
    status: 200,
    headers: {
      ...LOCAL_RESPONSE_HEADERS,
      'content-type': 'application/x-git-upload-pack-advertisement',
    },
  });
}

/**
 * Serve a stateless upload-pack request from the existing local bare mirror.
 *
 * The first stdout chunk decides between a 200 stream and a fail-closed null:
 * a command that exits before producing output never turns into an empty 200.
 */
export async function serveLocalUploadPack(
  project: MirrorProject,
  body: Uint8Array,
  protocol: string | undefined,
  signal?: AbortSignal,
): Promise<Response | null> {
  if (signal?.aborted) return null;
  const repoPath = localMirrorForProject(project);
  if (!repoPath) return null;

  const child = spawn('git', ['upload-pack', '--stateless-rpc', repoPath], {
    cwd: repoPath,
    env: localGitEnv(protocol),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const pending: Buffer[] = [];
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let childEnded = false;
  let childFailure: Error | null = null;
  let settled = false;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveFirst!: (response: Response | null) => void;
  const firstOutput = new Promise<Response | null>((resolve) => {
    resolveFirst = resolve;
  });

  const pump = () => {
    if (!streamController || cancelled) return;
    try {
      while (pending.length > 0) {
        streamController.enqueue(new Uint8Array(pending.shift()!));
      }
      if (childEnded) {
        if (childFailure) streamController.error(childFailure);
        else streamController.close();
      }
    } catch {
      // The consumer closed the stream; the child is already being stopped.
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      pump();
    },
    cancel() {
      cancelled = true;
      child.kill('SIGKILL');
    },
  });

  const cleanup = () => {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  };

  const failBeforeOutput = () => {
    if (settled) return;
    settled = true;
    cleanup();
    try {
      child.kill('SIGKILL');
    } catch {
      // The process may already have exited.
    }
    resolveFirst(null);
  };

  const onAbort = () => {
    if (!settled) failBeforeOutput();
    else {
      try {
        child.kill('SIGKILL');
      } catch {
        // The process may already have exited.
      }
    }
  };

  signal?.addEventListener('abort', onAbort, { once: true });
  timer = setTimeout(failBeforeOutput, LOCAL_GIT_TIMEOUT_MS);
  (timer as { unref?: () => void }).unref?.();

  child.on('error', (error) => {
    if (!settled) {
      failBeforeOutput();
      return;
    }
    childEnded = true;
    childFailure = error;
    pump();
  });
  // Drain stderr so git never blocks on a full pipe; the exit code decides the outcome.
  child.stderr.on('data', () => {});
  child.stdin.on('error', () => {});
  child.stdout.on('data', (chunk: Buffer) => {
    if (!settled) {
      settled = true;
      cleanup();
      pending.push(chunk);
      resolveFirst(
        new Response(stream, {
          status: 200,
          headers: {
            ...LOCAL_RESPONSE_HEADERS,
            'content-type': 'application/x-git-upload-pack-result',
          },
        }),
      );
      pump();
      return;
    }
    pending.push(chunk);
    pump();
  });
  child.on('close', (code, exitSignal) => {
    childEnded = true;
    if (code !== 0 && !childFailure) {
      childFailure = new Error(`git upload-pack exited with ${exitSignal ?? code}`);
    }
    if (!settled) {
      // Exited before producing any output: fail closed.
      settled = true;
      cleanup();
      resolveFirst(null);
      return;
    }
    pump();
  });

  try {
    if (body.byteLength > 0) {
      child.stdin.write(Buffer.from(body.buffer, body.byteOffset, body.byteLength));
    }
    child.stdin.end();
  } catch {
    failBeforeOutput();
  }

  return firstOutput;
}
