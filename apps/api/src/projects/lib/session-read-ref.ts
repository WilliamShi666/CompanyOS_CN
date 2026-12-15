import { projectSessions } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../../shared/db';
import { isUuid } from '../../shared/validate';
import { localProjectMirrorPath, mirrorHoldsBranch } from '../git/mirror';
import { runLocalMirrorGit } from '../git/local-mirror';
import type { GitBackedProject } from '../git/types';

/** The session's base ref, or the default branch / the asked ref when no session row matches. */
async function sessionBaseRef(project: GitBackedProject, ref: string): Promise<string> {
  const [session] = await db
    .select({ baseRef: projectSessions.baseRef })
    .from(projectSessions)
    .where(
      and(
        eq(projectSessions.projectId, project.projectId),
        eq(projectSessions.sessionId, ref),
        eq(projectSessions.branchName, ref),
      ),
    )
    .limit(1);
  return session ? session.baseRef || project.defaultBranch : ref;
}

/**
 * The ref a repository read uses for the ref a client asked for.
 *
 * A session's branch is named by its session id and reaches the remote with
 * the session's first push or change request. Session create no longer pushes
 * it (2026-10-30), so before that push the session's files are its base: the
 * box checked the base out and branched locally. A read at a session id the
 * mirror does not hold reads that session's base ref instead, so a parked
 * session's Files view shows the tree, not "empty".
 *
 * Any other ref, and a session branch the remote has, is returned as asked.
 * A session branch pushed moments ago counts (`mirrorHoldsBranch` fetches it).
 */
export async function sessionReadRef(project: GitBackedProject, ref: string): Promise<string> {
  if (!isUuid(ref)) return ref;
  try {
    if (await mirrorHoldsBranch(project, ref)) return ref;
  } catch {
    // The read reports the mirror failure itself.
    return ref;
  }
  return sessionBaseRef(project, ref);
}

/**
 * {@link sessionReadRef} without a mirror refresh or fetch.
 *
 * A session branch counts only when the existing local mirror already holds
 * it; otherwise its base ref answers. Used by the stale-mirror fallback, which
 * must never contact the remote.
 */
export async function sessionReadRefLocal(project: GitBackedProject, ref: string): Promise<string> {
  if (!isUuid(ref)) return ref;
  const repoPath = localProjectMirrorPath(project);
  if (repoPath) {
    const held = await runLocalMirrorGit(
      ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${ref}^{commit}`],
      repoPath,
    );
    if (held.exitCode === 0) return ref;
  }
  return sessionBaseRef(project, ref);
}
