/**
 * BUG-019: a parked permission ask is not a user refusal. The broker must keep
 * the two apart so Claude Code can tell the model the call did not run and
 * waits in Review, instead of reporting a plain denial that triggers retries.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import type { Options as ClaudeSdkOptions, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadHostConfig } from '@/lib/config/config'
import { resetKortixEventBusForTests } from '@/services/event-bus/kortix-event-bus'
import { createClaudeCodeHarnessService } from '@/harness/claude-code/service'
import {
  ExternalAskBroker,
  PARKED_PERMISSION_REASON,
  type ExternalPermissionOutcome,
} from '@/harness/shared/external-asks'
import { resetTurnBeginRelaysForTests, type relayPermission } from '@/harness/shared/turn-relay'

type RelayFn = typeof relayPermission

const ASK = {
  id: 'req-1',
  sessionID: 'ses-child',
  permission: 'Bash',
  patterns: ['ls -la'],
  tool: 'Bash',
  args: { command: 'ls -la' },
}

describe('ExternalAskBroker parked outcome', () => {
  test('live_wait_ms 0 parks the call instead of reporting a plain rejection', async () => {
    const broker = new ExternalAskBroker()
    const relay: RelayFn = async () => ({ liveWaitMs: 0 })

    const outcome = await broker.requestPermissionWithOutcome(ASK, relay)

    expect(outcome).toEqual({ reply: 'reject', parked: true })
    expect(broker.listPermissions()).toHaveLength(0)
  })

  test('legacy requestPermission still returns only the reply', async () => {
    const broker = new ExternalAskBroker()
    const relay: RelayFn = async () => ({ liveWaitMs: 0 })
    await expect(broker.requestPermission(ASK, relay)).resolves.toBe('reject')
  })

  test("a person's live reject is not marked parked", async () => {
    const broker = new ExternalAskBroker()
    const relay: RelayFn = async () => ({ liveWaitMs: 60_000 })
    const pending = broker.requestPermissionWithOutcome(ASK, relay)

    await Bun.sleep(0)
    expect(broker.listPermissions()).toHaveLength(1)
    expect(broker.replyPermission(ASK.id, 'reject')).toBe(true)

    expect(await pending).toEqual({ reply: 'reject', parked: false })
  })

  test('parkAll parks an ask that is already waiting live', async () => {
    const broker = new ExternalAskBroker()
    const relay: RelayFn = async () => ({ liveWaitMs: 60_000 })
    const pending = broker.requestPermissionWithOutcome(ASK, relay)

    await Bun.sleep(0)
    expect(broker.parkAll()).toBe(1)
    expect(await pending).toEqual({ reply: 'reject', parked: true })
  })

  test('parkAll during the relay still resolves the call as parked', async () => {
    const broker = new ExternalAskBroker()
    let release!: (value: { liveWaitMs: number }) => void
    const relayGate = new Promise<{ liveWaitMs: number }>((resolve) => {
      release = resolve
    })
    const relay: RelayFn = () => relayGate
    const pending = broker.requestPermissionWithOutcome(ASK, relay)

    await Bun.sleep(0)
    expect(broker.parkAll()).toBe(1)
    release({ liveWaitMs: 60_000 })

    expect(await pending).toEqual({ reply: 'reject', parked: true })
  })

  test('an expired live wait parks the call: the ask stays open in the API', async () => {
    const broker = new ExternalAskBroker({ timeoutMs: 10 })
    const relay: RelayFn = async () => ({ liveWaitMs: 60_000 })

    const outcome: ExternalPermissionOutcome = await broker.requestPermissionWithOutcome(ASK, relay)

    expect(outcome).toEqual({ reply: 'reject', parked: true })
    expect(broker.listPermissions()).toHaveLength(0)
  })
})

describe('Claude Code canUseTool parked permission', () => {
  const tempDirs: string[] = []
  const savedEnv = new Map<string, string | undefined>()
  const CONTROL_KEYS = ['KORTIX_PROJECT_ID', 'KORTIX_WORKSPACE_ID', 'KORTIX_SESSION_ID', 'KORTIX_TOKEN', 'KORTIX_API_URL'] as const
  let server: ReturnType<typeof Bun.serve>
  let liveWaitMs = 0
  let permissionRelays: Array<Record<string, unknown>> = []

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (req.method === 'POST' && url.pathname.endsWith('/turn-permission')) {
          const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
          permissionRelays.push(body)
          return Response.json({ ok: true, notified: false, live_wait_ms: liveWaitMs })
        }
        return Response.json({ ok: true })
      },
    })
  })

  afterAll(() => {
    server.stop(true)
  })

  beforeEach(() => {
    liveWaitMs = 0
    permissionRelays = []
    for (const key of CONTROL_KEYS) savedEnv.set(key, process.env[key])
    process.env.KORTIX_PROJECT_ID = 'proj-bug019'
    delete process.env.KORTIX_WORKSPACE_ID
    process.env.KORTIX_SESSION_ID = 'sess-bug019'
    process.env.KORTIX_TOKEN = 'tok-bug019'
    process.env.KORTIX_API_URL = `http://127.0.0.1:${server.port}`
  })

  afterEach(() => {
    resetKortixEventBusForTests()
    resetTurnBeginRelaysForTests()
    for (const key of CONTROL_KEYS) {
      const value = savedEnv.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    savedEnv.clear()
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  test('a parked Bash call returns the Review-wait instruction, and a real reject still returns Permission denied', async () => {
    const workspace = makeTempDir('cc-bug019-ws-')
    const stateRoot = makeTempDir('cc-bug019-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'claude-code',
    }
    const cfg = loadHostConfig(env)
    let capturedOptions: ClaudeSdkOptions | undefined
    let resolveTurnEnded!: () => void
    const turnEnded = new Promise<void>((resolve) => {
      resolveTurnEnded = resolve
    })

    const service = createClaudeCodeHarnessService(cfg, undefined, {
      sessionId: 'sess-bug019-child',
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => {
          resolveTurnEnded()
          return true
        },
        queryFn: ({ options }) => {
          capturedOptions = options
          async function* stream(): AsyncGenerator<SDKMessage> {
            yield {
              type: 'result',
              subtype: 'success',
              duration_ms: 1,
              duration_api_ms: 1,
              is_error: false,
              num_turns: 1,
              result: 'Done',
              stop_reason: 'end_turn',
              total_cost_usd: 0,
              usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
              modelUsage: {},
              permission_denials: [],
              uuid: '00000000-0000-0000-0000-000000000901',
              session_id: 'claude-bug019-1',
            } as unknown as SDKMessage
          }
          return stream()
        },
      },
    })

    await service.lifecycle.start()
    try {
      await service.turns.prompt('sess-bug019-child', {
        messageId: 'msg-bug019-1',
        parts: [{ type: 'text', text: 'Inspect the workspace' }],
      })
      await turnEnded
      const canUseTool = capturedOptions?.canUseTool
      if (!canUseTool) throw new Error('missing canUseTool')

      // The relay answers live_wait_ms: 0 (child/worker session): nobody can
      // answer live, so Claude must hear "parked", not "Permission denied".
      const parked = await canUseTool(
        'Bash',
        { command: 'ls -la' },
        { signal: new AbortController().signal, toolUseID: 'tu-parked-1', requestId: 'tu-parked-1' },
      )
      expect(parked).toEqual({ behavior: 'deny', message: PARKED_PERMISSION_REASON })
      if (!parked || parked.behavior !== 'deny') throw new Error('expected a deny result')
      expect(parked.message).not.toBe('Permission denied for Bash.')
      expect(permissionRelays).toHaveLength(1)
      expect(permissionRelays[0]).toMatchObject({ request_id: 'tu-parked-1', tool: 'Bash' })

      // A live ask that a person explicitly rejects keeps the plain denial.
      liveWaitMs = 60_000
      const liveResult = canUseTool(
        'Bash',
        { command: 'rm -rf tmp' },
        { signal: new AbortController().signal, toolUseID: 'tu-live-1', requestId: 'tu-live-1' },
      )
      for (let i = 0; i < 50; i += 1) {
        if (service.runtime()?.asks.listPermissions().some((p) => p.id === 'tu-live-1')) break
        await Bun.sleep(5)
      }
      expect(service.runtime()?.asks.replyPermission('tu-live-1', 'reject')).toBe(true)
      expect(await liveResult).toEqual({ behavior: 'deny', message: 'Permission denied for Bash.' })
    } finally {
      await service.lifecycle.stop()
    }
  })
})
