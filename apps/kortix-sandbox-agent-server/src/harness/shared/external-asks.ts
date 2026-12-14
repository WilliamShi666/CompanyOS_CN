import { createHash } from 'node:crypto'
import type {
  RuntimePermissionReply,
  RuntimePermissionRequest,
  RuntimeQuestion,
  RuntimeQuestionRequest,
} from '@kortix/api-contract/transcript'
import type { RuntimePendingRecord } from '@kortix/api-contract/runtime-relay'
import { relayPermission, relayQuestion } from './turn-relay'
import { INTERACTIVE_TOOL_TIMEOUT_MS, ToolTimeoutError, withToolHardTimeout } from './tool-timeout'

interface PendingPermissionEntry {
  request: RuntimePermissionRequest
  resolve: (result: ExternalPermissionOutcome) => void
  settled: boolean
  askedAt: string
}

interface PendingQuestionEntry {
  request: RuntimeQuestionRequest
  resolve: (answers: string[][] | null) => void
  settled: boolean
  askedAt: string
}

/**
 * What a parked permission call tells the model. Unlike a person's refusal,
 * nobody denied it: the call did not run, the ask waits in Review, and the
 * decision will arrive as a new message. Without this distinction the model
 * reads a plain denial and retries other tools, parking a new ask each time
 * (BUG-019). Mirrors `PARKED_PERMISSION_REASON` used by pi.
 */
export const PARKED_PERMISSION_REASON =
  'This call needs a person\'s approval and did not run. The request waits in their Review inbox; nobody answered it yet. ' +
  'Continue with work that does not need this call. When they approve, you get a message: then run exactly the same call again and it runs. ' +
  'If nothing else is left, end your turn and say in one line what you wait for. Do not retry the call before that message.'

/** A permission ask's reply, plus whether it was a live answer or a park. */
export interface ExternalPermissionOutcome {
  reply: RuntimePermissionReply
  /**
   * True when nobody answered live: the call must not run, the ask stays open
   * in apps/api, and a later decision arrives as a new message.
   */
  parked: boolean
}

/**
 * Shared human-in-the-loop permission and question broker for external adapters.
 * Relays asks to `apps/api`, enforces hard interactive timeouts (`15 min`),
 * and cleanly parks open asks during turn shutdown or API park requests.
 */
export class ExternalAskBroker {
  private readonly permissions = new Map<string, PendingPermissionEntry>()
  private readonly questions = new Map<string, PendingQuestionEntry>()
  private readonly grants = new Set<string>()
  private readonly timeoutMs: number

  constructor(options: { timeoutMs?: number } = {}) {
    this.timeoutMs = options.timeoutMs ?? INTERACTIVE_TOOL_TIMEOUT_MS
  }

  hasGrant(permission: string): boolean {
    return this.grants.has(permission)
  }

  setGrants(grants: readonly string[]): string[] {
    this.grants.clear()
    for (const g of grants) {
      const trimmed = g.trim()
      if (trimmed) this.grants.add(trimmed)
    }
    return [...this.grants]
  }

  grant(permission: string): void {
    const trimmed = permission.trim()
    if (trimmed) this.grants.add(trimmed)
  }

  listPermissions(): RuntimePermissionRequest[] {
    return [...this.permissions.values()].map((e) => e.request)
  }

  listQuestions(): RuntimeQuestionRequest[] {
    return [...this.questions.values()].map((e) => e.request)
  }

  /** The open permissions, as the runtime's `pending.permissions` records. */
  permissionRecords(): RuntimePendingRecord[] {
    return [...this.permissions.values()].map(({ request, askedAt }) => ({
      id: request.id,
      thread_id: request.sessionID,
      ...(request.tool?.callID ? { call_id: request.tool.callID } : {}),
      payload: {
        permission: request.permission,
        patterns: request.patterns,
        always: request.always,
        metadata: request.metadata,
      },
      asked_at: askedAt,
    }))
  }

  /** The open questions, as the runtime's `pending.questions` records. */
  questionRecords(): RuntimePendingRecord[] {
    return [...this.questions.values()].map(({ request, askedAt }) => ({
      id: request.id,
      thread_id: request.sessionID,
      ...(request.tool?.callID ? { call_id: request.tool.callID } : {}),
      payload: { questions: request.questions },
      asked_at: askedAt,
    }))
  }

  replyPermission(requestId: string, reply: RuntimePermissionReply): boolean {
    const entry = this.permissions.get(requestId)
    if (!entry || entry.settled) return false
    entry.settled = true
    this.permissions.delete(requestId)
    if (reply === 'always') this.grants.add(entry.request.permission)
    entry.resolve({ reply, parked: false })
    return true
  }

  private parkPermission(requestId: string): boolean {
    const entry = this.permissions.get(requestId)
    if (!entry || entry.settled) return false
    entry.settled = true
    this.permissions.delete(requestId)
    entry.resolve({ reply: 'reject', parked: true })
    return true
  }

  replyQuestion(requestId: string, answers: string[][]): boolean {
    const entry = this.questions.get(requestId)
    if (!entry || entry.settled) return false
    entry.settled = true
    this.questions.delete(requestId)
    entry.resolve(answers)
    return true
  }

  rejectQuestion(requestId: string): boolean {
    const entry = this.questions.get(requestId)
    if (!entry || entry.settled) return false
    entry.settled = true
    this.questions.delete(requestId)
    entry.resolve(null)
    return true
  }

  parkAll(): number {
    let parked = 0
    for (const [id, entry] of this.permissions) {
      if (entry.settled) continue
      if (this.parkPermission(id)) parked += 1
    }
    for (const [id, entry] of this.questions) {
      if (entry.settled) continue
      entry.settled = true
      this.questions.delete(id)
      entry.resolve(null)
      parked += 1
    }
    return parked
  }

  async requestPermission(
    input: {
      id: string
      sessionID: string
      permission: string
      patterns?: string[]
      callID?: string
      messageID?: string
      tool?: string
      args?: unknown
      signal?: AbortSignal
      onStateChanged?: () => void
    },
    relayFn: typeof relayPermission = relayPermission,
  ): Promise<RuntimePermissionReply> {
    return (await this.requestPermissionWithOutcome(input, relayFn)).reply
  }

  /**
   * Same as {@link requestPermission}, but keeps whether the ask was parked
   * apart from a person's refusal so adapters can tell the model the truth.
   */
  async requestPermissionWithOutcome(
    input: {
      id: string
      sessionID: string
      permission: string
      patterns?: string[]
      callID?: string
      messageID?: string
      tool?: string
      args?: unknown
      signal?: AbortSignal
      onStateChanged?: () => void
    },
    relayFn: typeof relayPermission = relayPermission,
  ): Promise<ExternalPermissionOutcome> {
    if (this.hasGrant(input.permission)) return { reply: 'always', parked: false }

    const request: RuntimePermissionRequest = {
      id: input.id,
      sessionID: input.sessionID,
      permission: input.permission,
      patterns: input.patterns ?? [],
      metadata: {
        ...(input.tool ? { tool: input.tool } : {}),
      },
      always: [input.permission],
      ...(input.callID && input.messageID ? { tool: { messageID: input.messageID, callID: input.callID } } : {}),
    }

    const replyPromise = new Promise<ExternalPermissionOutcome>((resolve) => {
      this.permissions.set(request.id, {
        request,
        resolve,
        settled: false,
        askedAt: new Date().toISOString(),
      })
    })
    input.onStateChanged?.()

    try {
      const toolName = input.tool ?? input.permission
      const argsHash = createHash('sha256').update(JSON.stringify({ tool: toolName, args: input.args ?? {} })).digest('hex')
      const relay = await relayFn(request, { tool: toolName, argsHash })
      if (relay?.approved) {
        if (relay.grant) this.grants.add(relay.grant)
        const reply: RuntimePermissionReply = relay.grant ? 'always' : 'once'
        this.replyPermission(request.id, reply)
        return { reply, parked: false }
      }
      if (relay?.liveWaitMs === 0) {
        // Nobody answers a worker/trigger/unattended session live: park the call
        // instead of pretending the person denied it.
        this.parkPermission(request.id)
        return { reply: 'reject', parked: true }
      }
      const timeout = Math.min(this.timeoutMs, relay?.liveWaitMs ?? this.timeoutMs)
      return await withToolHardTimeout('permission', timeout, input.signal, () => replyPromise)
    } catch (err) {
      this.permissions.delete(request.id)
      // A live wait that expires is a park too: the ask remains open in
      // apps/api and a later approval reaches the agent as a new message.
      if (err instanceof ToolTimeoutError) return { reply: 'reject', parked: true }
      return { reply: 'reject', parked: false }
    } finally {
      this.permissions.delete(request.id)
      input.onStateChanged?.()
    }
  }

  async askQuestions(
    input: {
      id: string
      sessionID: string
      questions: RuntimeQuestion[]
      callID?: string
      messageID?: string
      signal?: AbortSignal
      onStateChanged?: () => void
    },
    relayFn: typeof relayQuestion = relayQuestion,
    options?: { parkable?: boolean },
  ): Promise<string[][] | null> {
    const request: RuntimeQuestionRequest = {
      id: input.id,
      sessionID: input.sessionID,
      questions: input.questions,
      ...(input.callID && input.messageID ? { tool: { messageID: input.messageID, callID: input.callID } } : {}),
    }
    const answerPromise = new Promise<string[][] | null>((resolve) => {
      this.questions.set(request.id, {
        request,
        resolve,
        settled: false,
        askedAt: new Date().toISOString(),
      })
    })
    input.onStateChanged?.()

    try {
      const relay = await relayFn(request, { parkable: options?.parkable ?? true })
      if (relay?.answers) {
        this.replyQuestion(request.id, relay.answers)
        return relay.answers
      }
      if (relay?.liveWaitMs === 0) {
        this.rejectQuestion(request.id)
        return null
      }
      const timeout = Math.min(this.timeoutMs, relay?.liveWaitMs ?? this.timeoutMs)
      return await withToolHardTimeout('question', timeout, input.signal, () => answerPromise)
    } catch {
      this.questions.delete(request.id)
      return null
    } finally {
      this.questions.delete(request.id)
      input.onStateChanged?.()
    }
  }
}
