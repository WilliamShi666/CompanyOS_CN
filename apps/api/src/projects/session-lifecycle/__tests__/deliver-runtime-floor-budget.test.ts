/**
 * A server-queued prompt has no client polling `/start` to retry the
 * runtime-floor hold. Its delivery open must pass the first-turn staging
 * budget, while a client prompt keeps the default 120-second open budget.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { projects } from '@kortix/db';
import * as realActivity from '../../session-activity';
import * as realHeal from '../../lib/heal-session-token';
import * as realSessionOpen from '../../session-open';
import { RUNTIME_FLOOR_FIRST_TURN_STAGE_BUDGET_MS } from '../../session-open/runtime-floor-policy';
import type { ContinueSessionCommand } from '../types';

const SESSION_ID = 'sess-delivery-floor-1';
const PROJECT_ID = 'proj-delivery-floor-1';

let openedArgs: Array<Parameters<typeof realSessionOpen.openSession>[0]> = [];

mock.module('../../../shared/db', () => ({
  hasDatabase: () => true,
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () =>
            table === projects
              ? [{ projectId: PROJECT_ID, accountId: 'acct-1' }]
              : [
                  {
                    status: 'running',
                    sandboxProvider: 'cn-e2b',
                    baseRef: null,
                    agentName: 'default',
                    runtimeSessionId: null,
                    accountId: 'acct-1',
                    metadata: { source: 'ui', unattended: 'true' },
                  },
                ],
        }),
      }),
    }),
    update: () => ({ set: () => ({ where: async () => {} }) }),
  },
}));

mock.module('../../session-open', () => ({
  ...realSessionOpen,
  openSession: async (input: Parameters<typeof realSessionOpen.openSession>[0]) => {
    openedArgs.push(input);
    return {
      stage: 'ready',
      agent_name: 'default',
      retriable: false,
      sandbox: { external_id: 'ext-1', provider: 'cn-e2b' },
      runtime_session_id: 'oc-1',
      runtime_url: '/p/ext-1/8000',
    } as never;
  },
}));

mock.module('../../lib/heal-session-token', () => ({
  ...realHeal,
  healSupersededSessionToken: async () => {},
}));

mock.module('../../session-activity', () => ({
  ...realActivity,
  recordSessionActivity: async () => {},
}));

const { deliverAfterWake } = await import('../deliver');

function command(source: ContinueSessionCommand['source'], queued: boolean): ContinueSessionCommand {
  return {
    source,
    sessionId: SESSION_ID,
    text: 'work the goal',
    ...(queued ? { queuedAt: new Date('2026-12-16T00:00:00.000Z') } : {}),
  };
}

async function deliver(input: ContinueSessionCommand) {
  return deliverAfterWake({
    command: input,
    session: { projectId: PROJECT_ID, accountId: 'acct-1' },
    sessionId: SESSION_ID,
    userId: 'user-1',
    turnAgent: 'default',
    awakeEarly: Promise.resolve(null),
    sendPrompt: async () => true,
  });
}

beforeEach(() => {
  openedArgs = [];
});

describe('deliverAfterWake — runtime-floor staging budget', () => {
  test('a queued Goal prompt gets the first-turn staging budget', async () => {
    expect(await deliver(command('system:goal', true))).toBe('delivered');
    expect(openedArgs).toHaveLength(1);
    expect(openedArgs[0]?.runtimeFloorStageBudgetMs).toBe(RUNTIME_FLOOR_FIRST_TURN_STAGE_BUDGET_MS);
  });

  test('a queued channel prompt gets the first-turn staging budget', async () => {
    expect(await deliver(command('slack', true))).toBe('delivered');
    expect(openedArgs[0]?.runtimeFloorStageBudgetMs).toBe(RUNTIME_FLOOR_FIRST_TURN_STAGE_BUDGET_MS);
  });

  test('a system prompt without queuedAt gets the first-turn staging budget', async () => {
    expect(await deliver(command('system:goal', false))).toBe('delivered');
    expect(openedArgs[0]?.runtimeFloorStageBudgetMs).toBe(RUNTIME_FLOOR_FIRST_TURN_STAGE_BUDGET_MS);
  });

  test('a client prompt keeps the default /start staging budget', async () => {
    expect(await deliver(command('ui', false))).toBe('delivered');
    expect(openedArgs[0]?.runtimeFloorStageBudgetMs).toBeUndefined();
  });
});
