import { describe, expect, test } from 'bun:test';
import {
  TUNNEL_FAILURE_GAP_MS,
  TUNNEL_GRACE_MS,
  tunnelDeadReason,
  tunnelInGrace,
  tunnelOutputShowsUnregistered,
  tunnelProbeFailure,
} from '../lib';

const MINTED = 1_000_000;
const old = MINTED + TUNNEL_GRACE_MS; // first instant the watchdog may probe
const TUNNEL_NOT_FOUND = 'ERR Register tunnel error from server side error="Unauthorized: Tunnel not found"';

describe('tunnel watchdog verdict', () => {
  test('a tunnel younger than the grace is never dead, however many probes failed', () => {
    const now = MINTED + TUNNEL_GRACE_MS - 1;
    expect(tunnelInGrace(now, MINTED)).toBe(true);
    expect(tunnelDeadReason({ nowMs: now, mintedAtMs: MINTED, procExited: false, failuresMs: [MINTED + 10, MINTED + 70, MINTED + 130] })).toBeNull();
  });

  test('one failed probe is not dead', () => {
    expect(tunnelDeadReason({ nowMs: old + 30_000, mintedAtMs: MINTED, procExited: false, failuresMs: [old + 30_000] })).toBeNull();
  });

  test('two failed probes less than 60 s apart are not dead', () => {
    const f = [old + 1_000, old + 1_000 + TUNNEL_FAILURE_GAP_MS - 1];
    expect(tunnelDeadReason({ nowMs: f[1], mintedAtMs: MINTED, procExited: false, failuresMs: f })).toBeNull();
  });

  test('two failed probes 60 s apart are dead', () => {
    const f = [old + 1_000, old + 1_000 + TUNNEL_FAILURE_GAP_MS];
    expect(tunnelDeadReason({ nowMs: f[1], mintedAtMs: MINTED, procExited: false, failuresMs: f })).toBe('no health');
  });

  test('failures recorded inside the grace do not count toward the two', () => {
    const f = [MINTED + 10_000, old + 1_000];
    expect(tunnelDeadReason({ nowMs: old + 1_000, mintedAtMs: MINTED, procExited: false, failuresMs: f })).toBeNull();
  });

  test('an exited cloudflared is dead at any age', () => {
    expect(tunnelDeadReason({ nowMs: MINTED + 5_000, mintedAtMs: MINTED, procExited: true, failuresMs: [] })).toBe('cloudflared exited');
  });

  test('a deregistered quick tunnel is a failed probe even when the URL briefly answers', () => {
    expect(tunnelOutputShowsUnregistered(TUNNEL_NOT_FOUND)).toBe(true);
    expect(tunnelOutputShowsUnregistered('Tunnel not found')).toBe(true);
    expect(tunnelOutputShowsUnregistered('tunnel was unregistered')).toBe(true);
    expect(tunnelProbeFailure({ urlAnswers: true, output: 'tunnel ready' })).toBeNull();
    expect(tunnelProbeFailure({ urlAnswers: false, output: 'tunnel ready' })).toBe('no health');
    expect(tunnelProbeFailure({ urlAnswers: true, output: TUNNEL_NOT_FOUND })).toBe('tunnel not found');
  });

  test('a deregistered quick tunnel still needs two probes 60 s apart, after the grace', () => {
    const first = old + 1_000;
    expect(tunnelDeadReason({
      nowMs: first,
      mintedAtMs: MINTED,
      procExited: false,
      failuresMs: [first],
      failure: 'tunnel not found',
    })).toBeNull();

    const second = first + TUNNEL_FAILURE_GAP_MS;
    expect(tunnelDeadReason({
      nowMs: second,
      mintedAtMs: MINTED,
      procExited: false,
      failuresMs: [first, second],
      failure: 'tunnel not found',
    })).toBe('tunnel not found');

    expect(tunnelDeadReason({
      nowMs: MINTED + 10_000,
      mintedAtMs: MINTED,
      procExited: false,
      failuresMs: [MINTED + 1_000, MINTED + 10_000],
      failure: 'tunnel not found',
    })).toBeNull();
  });
});
