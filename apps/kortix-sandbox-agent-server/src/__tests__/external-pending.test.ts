import { afterEach, describe, expect, test } from 'bun:test'
import type { RuntimePending } from '@kortix/api-contract/runtime-relay'
import { ExternalAskBroker } from '@/harness/shared/external-asks'
import { createExternalTurnService, type ExternalRuntimeHandle } from '@/harness/shared/external-service'
import { ExternalSessionLogAdapter } from '@/harness/shared/external-session-log'
import { createRuntimeRouter } from '@/routes/kortix/runtime'
import { resetKortixEventBusForTests } from '@/services/event-bus/kortix-event-bus'
import { TEST_SANDBOX_TOKEN, fakeHarness, testConfig } from './helpers/daemon-test-app'

afterEach(() => {
  resetKortixEventBusForTests()
})

function makeRuntime(rootId: string, sessionLog: ExternalSessionLogAdapter, asks: ExternalAskBroker): ExternalRuntimeHandle {
  return {
    rootId,
    harnessId: 'codex',
    harnessVersion: '1.0.0',
    sessionLog,
    asks,
    getState: () => 'ok',
    busy: () => false,
    pid: () => null,
    selectedModel: () => null,
    admit: async () => ({ messageId: 'm-stub', done: Promise.resolve('completed') }),
    steer: async () => 'no_turn',
    abort: async () => {},
    compact: async () => {},
    reconfigure: async () => {},
    stateDoc: () => ({}),
    stateEtag: () => '"stub"',
    turnProbe: () => ({ inFlight: false, end: null, orphanedPrompt: false }),
  }
}

async function readPending(turns: ReturnType<typeof createExternalTurnService>): Promise<RuntimePending> {
  const cfg = testConfig({ harness: 'codex' })
  const app = createRuntimeRouter(cfg, fakeHarness().queries.bind({ cfg }), { turns })
  const res = await app.request('/pending', {
    headers: { Authorization: `Bearer ${TEST_SANDBOX_TOKEN}` },
  })
  expect(res.status).toBe(200)
  return (await res.json()) as RuntimePending
}

describe('external runtime pending contract', () => {
  test('returns string thread statuses for the root and child threads', async () => {
    const rootId = 'sess-pending-root'
    const sessionLog = new ExternalSessionLogAdapter({
      sessionId: rootId,
      rootThreadId: rootId,
      harness: 'codex',
      harnessVersion: '1.0.0',
    })
    sessionLog.ensureThread({ threadId: 'child-busy', parentThreadId: rootId, agent: 'helper' })
    sessionLog.ensureThread({ threadId: 'child-compacting', parentThreadId: rootId, agent: 'helper' })
    sessionLog.ensureThread({ threadId: 'child-idle', parentThreadId: rootId, agent: 'helper' })
    sessionLog.setThreadStatus(rootId, 'busy')
    sessionLog.setThreadStatus('child-busy', 'retry')
    sessionLog.setThreadStatus('child-compacting', 'compacting')

    const asks = new ExternalAskBroker()
    const turns = createExternalTurnService(() => makeRuntime(rootId, sessionLog, asks))

    const body = await readPending(turns)

    expect(body).toEqual({
      statuses: {
        [rootId]: 'busy',
        'child-busy': 'busy',
        'child-compacting': 'compacting',
        'child-idle': 'idle',
      },
      permissions: [],
      questions: [],
    })
  })

  test('returns pending asks as runtime records with thread_id, payload and asked_at', async () => {
    const rootId = 'sess-pending-asks'
    const sessionLog = new ExternalSessionLogAdapter({
      sessionId: rootId,
      rootThreadId: rootId,
      harness: 'codex',
      harnessVersion: '1.0.0',
    })
    const asks = new ExternalAskBroker()
    const permission = asks.requestPermissionWithOutcome(
      {
        id: 'perm-1',
        sessionID: rootId,
        permission: 'bash',
        patterns: ['echo ok'],
        tool: 'bash',
        args: { command: 'echo ok' },
        callID: 'call-perm',
        messageID: 'msg-1',
      },
      async () => ({ liveWaitMs: 60_000 }),
    )
    const question = asks.askQuestions(
      {
        id: 'que-1',
        sessionID: rootId,
        callID: 'call-que',
        messageID: 'msg-2',
        questions: [
          {
            header: 'Choice',
            question: 'Which option?',
            options: [{ label: 'A', description: 'First option' }],
          },
        ],
      },
      async () => ({ liveWaitMs: 60_000 }),
    )
    expect(asks.listPermissions()).toHaveLength(1)
    expect(asks.listQuestions()).toHaveLength(1)

    const turns = createExternalTurnService(() => makeRuntime(rootId, sessionLog, asks))
    const body = await readPending(turns)

    expect(body.statuses).toEqual({ [rootId]: 'idle' })
    expect(body.permissions).toEqual([
      {
        id: 'perm-1',
        thread_id: rootId,
        call_id: 'call-perm',
        payload: {
          permission: 'bash',
          patterns: ['echo ok'],
          always: ['bash'],
          metadata: { tool: 'bash' },
        },
        asked_at: expect.any(String),
      },
    ])
    expect(body.questions).toEqual([
      {
        id: 'que-1',
        thread_id: rootId,
        call_id: 'call-que',
        payload: {
          questions: [
            {
              header: 'Choice',
              question: 'Which option?',
              options: [{ label: 'A', description: 'First option' }],
            },
          ],
        },
        asked_at: expect.any(String),
      },
    ])
    expect(Number.isNaN(Date.parse(body.permissions[0]!.asked_at))).toBe(false)
    expect(Number.isNaN(Date.parse(body.questions[0]!.asked_at))).toBe(false)

    asks.replyPermission('perm-1', 'once')
    asks.replyQuestion('que-1', [['A']])
    await Promise.all([permission, question])
  })
})
