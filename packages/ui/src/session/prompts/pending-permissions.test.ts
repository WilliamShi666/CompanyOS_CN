import { describe, expect, test } from 'bun:test';
import { mergePendingPermissions, type ParkedPermissionAsk } from './pending-permissions';
import type { PermissionRequest } from '../../internal/session-types/types';

const live = (id: string): PermissionRequest => ({
  id,
  sessionID: 'session-1',
  permission: 'bash',
  patterns: ['ls'],
  metadata: {},
  always: ['*'],
});

const parked = (requestId: string, overrides: Partial<ParkedPermissionAsk> = {}): ParkedPermissionAsk => ({
  kind: 'permission',
  request_id: requestId,
  permission: { permission: 'bash', patterns: ['ls'], args: { command: 'ls' } },
  ...overrides,
});

describe('mergePendingPermissions', () => {
  test('keeps a parked permission that has no live copy', () => {
    const merged = mergePendingPermissions({
      livePermissions: [],
      parkedAsks: [parked('req-1')],
      resolvedPermissionIds: [],
      sessionId: 'session-1',
    });
    expect(merged).toEqual([
      {
        id: 'req-1',
        sessionID: 'session-1',
        permission: 'bash',
        patterns: ['ls'],
        metadata: { command: 'ls' },
        always: ['*'],
      },
    ]);
  });

  test('does not duplicate a parked permission that is still live', () => {
    const merged = mergePendingPermissions({
      livePermissions: [live('req-1')],
      parkedAsks: [parked('req-1')],
      resolvedPermissionIds: [],
      sessionId: 'session-1',
    });
    expect(merged.map((p) => p.id)).toEqual(['req-1']);
  });

  test('never resurrects a permission the person answered live', () => {
    // The live card left the pending store after the reply; the stored asks
    // list still lags until its next 30 s poll (Hermes approval residue).
    const merged = mergePendingPermissions({
      livePermissions: [],
      parkedAsks: [parked('answered-1')],
      resolvedPermissionIds: ['answered-1'],
      sessionId: 'session-1',
    });
    expect(merged).toEqual([]);
  });

  test('ignores question asks and keeps live permissions in order', () => {
    const merged = mergePendingPermissions({
      livePermissions: [live('live-1')],
      parkedAsks: [parked('q-1', { kind: 'question', permission: null }), parked('req-2')],
      resolvedPermissionIds: ['unrelated'],
      sessionId: 'session-1',
    });
    expect(merged.map((p) => p.id)).toEqual(['live-1', 'req-2']);
  });
});
