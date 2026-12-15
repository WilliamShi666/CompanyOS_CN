/**
 * Tracks sessions that were just created in THIS browser session, so the session
 * page can show the instant typeable shell (not the resume loader) for them.
 *
 * An in-memory Set — not sessionStorage — because creation and the subsequent
 * navigation happen in the same JS context (SPA pushState / client nav), so this
 * is immune to serialization, key-encoding, and write-ordering quirks. A hard
 * reload clears it, which is correct: a reloaded session is a resume, not new.
 */
const freshSessions = new Set<string>();
/** A window that creates thousands of sessions forgets the oldest marks. */
const MAX_FRESH_SESSIONS = 500;

/**
 * Sessions whose create request is still capable of landing. The API can take
 * minutes when its git prep is slow; a 404 is not authoritative until the
 * create has either answered or this deadline expires.
 */
export const SESSION_CREATE_PENDING_TTL_MS = 5 * 60_000;
const createPending = new Map<string, number>();

export function markSessionFresh(id: string | null | undefined): void {
  if (!id) return;
  freshSessions.add(id);
  if (freshSessions.size > MAX_FRESH_SESSIONS) {
    freshSessions.delete(freshSessions.values().next().value as string);
  }
}

export function isSessionFresh(id: string | null | undefined): boolean {
  return !!id && freshSessions.has(id);
}

export function clearSessionFresh(id: string | null | undefined): void {
  if (id) freshSessions.delete(id);
}

export function markSessionCreatePending(
  id: string | null | undefined,
  now = Date.now(),
): void {
  if (!id) return;
  createPending.set(id, now + SESSION_CREATE_PENDING_TTL_MS);
  if (createPending.size > MAX_FRESH_SESSIONS) {
    createPending.delete(createPending.keys().next().value as string);
  }
}

export function isSessionCreatePending(
  id: string | null | undefined,
  now = Date.now(),
): boolean {
  if (!id) return false;
  const expiresAt = createPending.get(id);
  if (expiresAt === undefined) return false;
  if (expiresAt > now) return true;
  createPending.delete(id);
  return false;
}

export function clearSessionCreatePending(id: string | null | undefined): void {
  if (id) createPending.delete(id);
}
