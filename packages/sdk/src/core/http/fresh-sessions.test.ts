import { describe, expect, test } from 'bun:test';
import {
  SESSION_CREATE_PENDING_TTL_MS,
  clearSessionCreatePending,
  clearSessionFresh,
  isSessionCreatePending,
  isSessionFresh,
  markSessionCreatePending,
  markSessionFresh,
} from './fresh-sessions';

describe('fresh-session registry (04#11)', () => {
  test('is bounded: a long-lived window that creates thousands of sessions forgets the oldest', () => {
    for (let i = 0; i < 5_000; i++) markSessionFresh(`bound-${i}`);
    expect(isSessionFresh('bound-0')).toBe(false);
    expect(isSessionFresh('bound-4999')).toBe(true);
    clearSessionFresh('bound-4999');
    expect(isSessionFresh('bound-4999')).toBe(false);
  });
});

describe('session-create pending marker', () => {
  test('keeps a minted id pending across the observed slow-create window, then expires', () => {
    const now = 1_000;
    markSessionCreatePending('creating', now);
    expect(isSessionCreatePending('creating', now + 112_477)).toBe(true);
    expect(isSessionCreatePending('creating', now + SESSION_CREATE_PENDING_TTL_MS - 1)).toBe(true);
    expect(isSessionCreatePending('creating', now + SESSION_CREATE_PENDING_TTL_MS)).toBe(false);
  });

  test('clears once the server row is visible', () => {
    markSessionCreatePending('landed');
    expect(isSessionCreatePending('landed')).toBe(true);
    clearSessionCreatePending('landed');
    expect(isSessionCreatePending('landed')).toBe(false);
  });
});
