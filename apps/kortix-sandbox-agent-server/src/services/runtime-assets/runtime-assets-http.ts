/**
 * Bounded HTTP reads for runtime assets.
 *
 * A measured 126 MB CLI or 160 MB daemon can legitimately take several minutes
 * on a slow link. A fixed total deadline of 180s therefore aborts a transfer
 * that is still making progress. The two limits here separate the two failure
 * modes:
 *
 *   - `totalMs` bounds the whole transfer so a trickling response cannot hold
 *     the single-flight reconcile pass forever.
 *   - `idleMs` aborts a connection that stops producing bytes. Every received
 *     body chunk resets it, so slow-but-healthy downloads are not cut off.
 */

export interface RuntimeAssetFetchTimeouts {
  /** Wall-clock limit for the whole transfer, headers and body included. */
  totalMs: number
  /** Maximum silence while waiting for headers or another body chunk. */
  idleMs: number
}

/** The manifest is a small JSON document on the boot critical path. */
export const RUNTIME_ASSET_MANIFEST_TIMEOUT_MS = 15_000

export const RUNTIME_ASSET_MANIFEST_TIMEOUTS: RuntimeAssetFetchTimeouts = {
  totalMs: RUNTIME_ASSET_MANIFEST_TIMEOUT_MS,
  idleMs: RUNTIME_ASSET_MANIFEST_TIMEOUT_MS,
}

/** Ten minutes covers a ~160 MB artifact at ~280 KB/s; the idle limit catches stalls. */
export const RUNTIME_ASSET_DOWNLOAD_TOTAL_TIMEOUT_MS = 10 * 60_000
export const RUNTIME_ASSET_DOWNLOAD_IDLE_TIMEOUT_MS = 60_000

export const RUNTIME_ASSET_DOWNLOAD_TIMEOUTS: RuntimeAssetFetchTimeouts = {
  totalMs: RUNTIME_ASSET_DOWNLOAD_TOTAL_TIMEOUT_MS,
  idleMs: RUNTIME_ASSET_DOWNLOAD_IDLE_TIMEOUT_MS,
}

export class RuntimeAssetTimeoutError extends Error {
  readonly kind: 'idle' | 'total'

  constructor(kind: 'idle' | 'total', timeouts: RuntimeAssetFetchTimeouts) {
    super(
      kind === 'idle'
        ? `runtime asset transfer stalled for ${timeouts.idleMs}ms`
        : `runtime asset transfer exceeded ${timeouts.totalMs}ms`,
    )
    this.name = 'TimeoutError'
    this.kind = kind
  }
}

export interface RuntimeAssetFetchResponse {
  response: Response
  readBytes(): Promise<Buffer>
  readText(): Promise<string>
  dispose(): Promise<void>
}

interface BunNoIdleTimeoutInit extends RequestInit {
  /** Bun: `false` disables the runtime's hidden 300s idle timeout. */
  timeout?: false
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * Start a fetch under one total deadline and one resettable idle deadline.
 * The deadlines cover waiting for headers and reading the response body.
 */
export async function fetchRuntimeAsset(
  fetchImpl: typeof fetch,
  url: string,
  init: Omit<RequestInit, 'signal'>,
  timeouts: RuntimeAssetFetchTimeouts,
): Promise<RuntimeAssetFetchResponse> {
  if (!Number.isFinite(timeouts.totalMs) || timeouts.totalMs <= 0) {
    throw new RuntimeAssetTimeoutError('total', timeouts)
  }
  if (!Number.isFinite(timeouts.idleMs) || timeouts.idleMs <= 0) {
    throw new RuntimeAssetTimeoutError('idle', timeouts)
  }

  const controller = new AbortController()
  let timedOut: 'idle' | 'total' | null = null
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let totalTimer: ReturnType<typeof setTimeout> | null = null
  let activeReader: {
    cancel(reason?: unknown): Promise<void>
    releaseLock(): void
  } | null = null
  let bodyConsumed = false
  let disposed = false

  const clearIdle = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }
  const clearTimers = () => {
    clearIdle()
    if (totalTimer !== null) {
      clearTimeout(totalTimer)
      totalTimer = null
    }
  }
  const failWithTimeout = (kind: 'idle' | 'total') => {
    if (timedOut !== null || controller.signal.aborted) return
    timedOut = kind
    const error = new RuntimeAssetTimeoutError(kind, timeouts)
    controller.abort(error)
    if (activeReader) void activeReader.cancel(error).catch(() => {})
  }
  const armIdle = () => {
    clearIdle()
    idleTimer = setTimeout(() => failWithTimeout('idle'), timeouts.idleMs)
  }

  armIdle()
  totalTimer = setTimeout(() => failWithTimeout('total'), timeouts.totalMs)

  // Make totalMs and idleMs the only deadlines this transfer observes.
  const requestInit: BunNoIdleTimeoutInit = {
    ...init,
    signal: controller.signal,
    timeout: false,
  }
  let response: Response
  let fetchPromise: Promise<Response> | undefined
  try {
    fetchPromise = fetchImpl(url, requestInit)
    response = await raceWithSignal(fetchPromise, controller.signal)
  } catch (error) {
    clearTimers()
    if (timedOut !== null) {
      if (fetchPromise) {
        void fetchPromise.then(
          (late) => late.body?.cancel().catch(() => {}),
          () => {},
        )
      }
      throw new RuntimeAssetTimeoutError(timedOut, timeouts)
    }
    throw error
  }

  if (timedOut !== null) {
    clearTimers()
    void response.body?.cancel().catch(() => {})
    throw new RuntimeAssetTimeoutError(timedOut, timeouts)
  }
  // Headers arrived. Reset the idle window for the body, without extending the
  // total deadline.
  armIdle()

  const dispose = async () => {
    if (disposed) return
    disposed = true
    clearTimers()
    if (activeReader) {
      try {
        activeReader.releaseLock()
      } catch {
        // A pending read still owns the lock. The abort path cancels the stream.
      }
      activeReader = null
    } else if (!bodyConsumed) {
      await response.body?.cancel().catch(() => {})
    }
  }

  const readBytes = async (): Promise<Buffer> => {
    if (bodyConsumed) throw new Error('runtime asset response body already consumed')
    bodyConsumed = true

    if (!response.body) {
      clearTimers()
      if (timedOut !== null) throw new RuntimeAssetTimeoutError(timedOut, timeouts)
      return Buffer.alloc(0)
    }

    const reader = response.body.getReader()
    activeReader = reader
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    let complete = false
    try {
      for (;;) {
        const next = await raceWithSignal(reader.read(), controller.signal)
        if (timedOut !== null) throw new RuntimeAssetTimeoutError(timedOut, timeouts)
        if (next.done) {
          complete = true
          break
        }
        if (next.value.byteLength > 0) {
          armIdle()
          chunks.push(next.value)
          totalBytes += next.value.byteLength
        }
      }
      clearTimers()
      return Buffer.concat(chunks, totalBytes)
    } catch (error) {
      clearTimers()
      if (timedOut !== null) throw new RuntimeAssetTimeoutError(timedOut, timeouts)
      throw error
    } finally {
      if (activeReader === reader) activeReader = null
      if (complete) {
        try {
          reader.releaseLock()
        } catch {
          // The stream finished; a release failure is not actionable.
        }
      } else {
        void reader.cancel(controller.signal.reason).catch(() => {})
      }
    }
  }

  const readText = async (): Promise<string> => new TextDecoder().decode(await readBytes())

  return { response, readBytes, readText, dispose }
}
