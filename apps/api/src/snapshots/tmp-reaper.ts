// Reaper for stale snapshot/build temp dirs.
//
// build-context.ts, warm-bake.ts, and the various CLI/e2e helpers all stage work
// into mkdtemp(tmpdir(), 'kortix-…-') dirs and hand cleanup back to the caller.
// Any error path or missed cleanup() leaks a dir full of staged binaries/tarballs
// into the container's writable layer — which is node ephemeral storage. Over
// many session-boot/bake builds these accumulate to GBs (observed ~20GB/pod),
// fill the node disk, and trip kubelet DiskPressure → pods get evicted cluster-
// wide. quota-gc.ts only reaps provider-side images, not these local dirs.
//
// This sweep runs on EVERY replica (build contexts are created on any pod during
// on-demand session boot, not just the leader) and removes kortix-* temp dirs
// whose mtime is older than MAX_AGE. Tree-thread scratch directories are
// long-lived: tree-jobs.ts owns their cleanup on thread stop and process exit.

import { readdir, stat, rm, utimes } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { logger } from '../lib/logger';

const PREFIX = 'kortix-';
const MAX_AGE_MS = 30 * 60 * 1000; // older than this ⇒ abandoned
const DEFAULT_HEARTBEAT_MS = 5 * 60 * 1000; // refresh mtime well inside MAX_AGE_MS

// In-process pin counts for active build contexts and tarballs. Prevents this
// process's reaper sweep from removing a path while a build or upload retry is
// still using it, even when slow uplinks push wall-clock time past MAX_AGE_MS.
const activeTmpPathCounts = new Map<string, number>();

/** Refresh a temp path's mtime so sibling processes sharing /tmp also see it as active. */
export async function touchActiveTmpPath(path: string): Promise<void> {
  const now = new Date();
  await utimes(path, now, now).catch(() => {});
}

/**
 * Pin a temp file or directory as actively in use by an in-flight snapshot
 * build or upload. While retained:
 *  - `runTmpReaperSweep()` in this process skips it regardless of mtime;
 *  - a periodic `.unref()`ed `utimes` heartbeat refreshes its on-disk mtime so
 *    any other process sweeping the same `/tmp` also treats it as live.
 *
 * Call the returned idempotent release function in `finally` once all attempts
 * finish so genuinely abandoned files remain reclaimable.
 */
export function retainActiveTmpPath(
  path: string,
  opts: { heartbeatMs?: number } = {},
): () => void {
  const key = resolve(path);
  activeTmpPathCounts.set(key, (activeTmpPathCounts.get(key) ?? 0) + 1);
  void touchActiveTmpPath(key);

  const heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  let released = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = () => {
    if (released || heartbeatMs <= 0) return;
    timer = setTimeout(() => {
      void touchActiveTmpPath(key).finally(schedule);
    }, heartbeatMs);
    timer.unref?.();
  };
  schedule();

  return () => {
    if (released) return;
    released = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const next = (activeTmpPathCounts.get(key) ?? 1) - 1;
    if (next <= 0) activeTmpPathCounts.delete(key);
    else activeTmpPathCounts.set(key, next);
  };
}

/** Pin one or more temp paths for the duration of `run`, releasing them in `finally`. */
export async function withActiveTmpPaths<T>(
  paths: readonly string[],
  run: () => Promise<T>,
  opts: { heartbeatMs?: number } = {},
): Promise<T> {
  const releases = paths.map((p) => retainActiveTmpPath(p, opts));
  try {
    return await run();
  } finally {
    for (const release of releases) release();
  }
}

/** One sweep. replica/tmp-reaper.ts runs it every 10 min on every replica. */
export async function runTmpReaperSweep(): Promise<void> {
  const dir = tmpdir();
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }
  const now = Date.now();
  let reclaimed = 0;
  for (const name of entries) {
    if (!name.startsWith(PREFIX)) continue;
    // An idle tree thread still owns this directory, regardless of its mtime.
    // TreeJobs removes it on stop and sweeps folders left by dead processes.
    if (name.startsWith('kortix-tree-thread-')) continue;
    const path = join(dir, name);
    if (activeTmpPathCounts.has(resolve(path))) continue;
    try {
      const s = await stat(path);
      if (now - s.mtimeMs < MAX_AGE_MS) continue; // leave in-flight contexts alone
      await rm(path, { recursive: true, force: true });
      reclaimed++;
    } catch {
      // racing build, already gone, or perms — skip, retry next sweep
    }
  }
  if (reclaimed > 0) {
    logger.info('[tmp-reaper] reclaimed stale build contexts', { count: reclaimed });
  }

  try {
    const { reapGitCacheOverBudget } = await import('../projects/git/mirror');
    const { totalBytes, deleted, freedBytes } = await reapGitCacheOverBudget();
    if (deleted > 0) {
      logger.info('[tmp-reaper] evicted LRU git mirrors over cache budget', {
        deleted,
        freedMb: Math.round(freedBytes / (1024 * 1024)),
        remainingMb: Math.round(totalBytes / (1024 * 1024)),
      });
    }
  } catch (err) {
    logger.warn('[tmp-reaper] git-cache sweep failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
