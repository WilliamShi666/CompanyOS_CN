import { describe, expect, test } from 'bun:test';
import {
  formatOwnerLostMessage,
  shouldBlockOnOwnerFailure,
} from './reconcile';
import { agentHasGoalShell, goalAgentShellError } from './rules';
import type { GoalRow } from './store';

describe('goal owner failure & setup diagnostics', () => {
  test('formatOwnerLostMessage preserves the concrete session failure reason instead of hiding it', () => {
    expect(formatOwnerLostMessage('failed', 'prompt delivery dead-lettered: the session was not ready in time')).toBe(
      'The owner session failed: prompt delivery dead-lettered: the session was not ready in time',
    );
    expect(formatOwnerLostMessage('failed', '   ')).toBe(
      'The owner session failed and nothing wakes a successor.',
    );
    expect(formatOwnerLostMessage('failed', null)).toBe(
      'The owner session failed and nothing wakes a successor.',
    );
    expect(formatOwnerLostMessage('missing', 'anything')).toBe(
      'The owner session is gone and no successor took over.',
    );
  });

  test('shouldBlockOnOwnerFailure immediately blocks draft, setup, waiting, session_cap and bound goals, while leaving active goals for successor adoption', () => {
    const base = {
      state: 'draft' as const,
      pausedAt: null,
      blockedReason: null as GoalRow['blockedReason'],
      ownerSessionId: 's-owner',
      setup: {} as Record<string, unknown>,
    };
    // Draft goal whose owner session fails: nothing wakes a successor -> must block immediately.
    expect(shouldBlockOnOwnerFailure(base, 's-owner')).toBe(true);
    // Goal still in setup whose owner session fails: must block immediately.
    expect(shouldBlockOnOwnerFailure({ ...base, blockedReason: 'setup' }, 's-owner')).toBe(true);
    // Active goal at session_cap: heartbeat off -> must block immediately.
    expect(shouldBlockOnOwnerFailure({ ...base, state: 'active', blockedReason: 'session_cap' }, 's-owner')).toBe(true);
    // Waiting on user goal: heartbeat off -> must block immediately.
    expect(shouldBlockOnOwnerFailure({ ...base, state: 'waiting_on_user' }, 's-owner')).toBe(true);
    // Active non-bound goal with live heartbeat: next heartbeat wakes a successor -> do not pre-block.
    expect(shouldBlockOnOwnerFailure({ ...base, state: 'active' }, 's-owner')).toBe(false);
    // Bound (chat) goal even while active: has no successor -> must block immediately.
    expect(shouldBlockOnOwnerFailure({ ...base, state: 'active', setup: { bound: true } }, 's-owner')).toBe(true);
    // Already owner_lost, paused, closed, or non-owner session: no-op.
    expect(shouldBlockOnOwnerFailure({ ...base, blockedReason: 'owner_lost' }, 's-owner')).toBe(false);
    expect(shouldBlockOnOwnerFailure({ ...base, pausedAt: new Date() }, 's-owner')).toBe(false);
    expect(shouldBlockOnOwnerFailure({ ...base, state: 'done' }, 's-owner')).toBe(false);
    expect(shouldBlockOnOwnerFailure(base, 's-other')).toBe(false);
  });

  test('goalAgentShellError refuses read-only / no-bash agents with an actionable message', () => {
    const manifest = {
      agents: {
        'triage-ro': { tools: ['read', 'write', 'edit', 'glob', 'grep', 'show', 'question'] },
        worker: { tools: '*' },
      },
    };
    expect(agentHasGoalShell(manifest, 'triage-ro')).toBe(false);
    expect(goalAgentShellError(manifest, 'triage-ro')).toContain('bash');
    expect(goalAgentShellError(manifest, 'worker')).toBeNull();
  });
});
