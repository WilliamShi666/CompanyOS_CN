import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fetchArtifact, fetchJson } from '@/services/runtime-assets/runtime-assets-download'
import {
  RuntimeAssetTimeoutError,
  type RuntimeAssetFetchTimeouts,
} from '@/services/runtime-assets/runtime-assets-http'

const BASE = 'https://api.test.invalid/v1/runtime-assets'
const TOKEN = 'kortix_pat_test'

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true })
})

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function pacedStream(
  bytes: Uint8Array,
  parts: number,
  intervalMs: number,
): ReadableStream<Uint8Array> {
  const stride = Math.max(1, Math.ceil(bytes.length / parts))
  let offset = 0
  return new ReadableStream({
    async pull(controller) {
      if (offset >= bytes.length) {
        controller.close()
        return
      }
      const end = Math.min(bytes.length, offset + stride)
      const part = bytes.slice(offset, end)
      offset = end
      await pause(intervalMs)
      controller.enqueue(part)
    },
  })
}

function stalledStream(prefix: Uint8Array, onCancel: () => void): ReadableStream<Uint8Array> {
  let sent = false
  return new ReadableStream({
    pull(controller) {
      if (!sent) {
        sent = true
        controller.enqueue(prefix)
        return
      }
      return new Promise<void>(() => {})
    },
    cancel() {
      onCancel()
    },
  })
}

async function settlesWithin<T>(promise: Promise<T>, limitMs = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`operation did not settle within ${limitMs}ms`)),
          limitMs,
        )
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const TIMEOUTS: RuntimeAssetFetchTimeouts = { totalMs: 2000, idleMs: 25 }

describe('fetchArtifact full download', () => {
  test('keeps reading while bytes keep arriving past the idle window', async () => {
    const payload = new TextEncoder().encode('CLI-BYTES-'.repeat(10))
    const calls: string[] = []
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input)
      calls.push(url)
      if (url.includes('/chunks/')) return new Response('missing', { status: 404 })
      if (url.endsWith('/cli')) return new Response(pacedStream(payload, 12, 5))
      return new Response('unexpected', { status: 500 })
    }) as unknown as typeof fetch

    const result = await settlesWithin(
      fetchArtifact(
        fetchImpl,
        BASE,
        TOKEN,
        'cli',
        sha(payload),
        `${BASE}/cli`,
        [],
        TIMEOUTS,
      ),
    )

    expect('bytes' in result).toBe(true)
    if ('bytes' in result) expect(Buffer.compare(result.bytes, Buffer.from(payload))).toBe(0)
    expect(calls[0]).toBe(`${BASE}/chunks/cli`)
    expect(calls).toContain(`${BASE}/cli`)
  })

  test('aborts and cancels a body that stops producing bytes', async () => {
    const prefix = new TextEncoder().encode('partial')
    let cancelled = false
    const fetchImpl = (async (input: string | URL | Request) => {
      if (String(input).includes('/chunks/')) return new Response('missing', { status: 404 })
      return new Response(stalledStream(prefix, () => (cancelled = true)))
    }) as unknown as typeof fetch

    const observed = await settlesWithin(
      fetchArtifact(
        fetchImpl,
        BASE,
        TOKEN,
        'cli',
        '0'.repeat(64),
        `${BASE}/cli`,
        [],
        { totalMs: 2000, idleMs: 25 },
      ).catch((error: unknown) => error),
    )
    await pause(0)

    expect(observed).toBeInstanceOf(RuntimeAssetTimeoutError)
    expect((observed as RuntimeAssetTimeoutError).kind).toBe('idle')
    expect((observed as RuntimeAssetTimeoutError).name).toBe('TimeoutError')
    expect(cancelled).toBe(true)
  })

  test('aborts a request that never returns response headers', async () => {
    const fetchImpl = (() => new Promise<Response>(() => {})) as unknown as typeof fetch

    const observed = await settlesWithin(
      fetchArtifact(
        fetchImpl,
        BASE,
        TOKEN,
        'cli',
        '0'.repeat(64),
        `${BASE}/cli`,
        [],
        { totalMs: 2000, idleMs: 25 },
      ).catch((error: unknown) => error),
    )

    expect(observed).toBeInstanceOf(RuntimeAssetTimeoutError)
    expect((observed as RuntimeAssetTimeoutError).kind).toBe('idle')
  })

  test('the total timeout still bounds a transfer that keeps progressing', async () => {
    const payload = new TextEncoder().encode('slow-but-endless')
    const fetchImpl = (async (input: string | URL | Request) => {
      if (String(input).includes('/chunks/')) return new Response('missing', { status: 404 })
      return new Response(pacedStream(payload, 20, 10))
    }) as unknown as typeof fetch

    const observed = await settlesWithin(
      fetchArtifact(
        fetchImpl,
        BASE,
        TOKEN,
        'cli',
        sha(payload),
        `${BASE}/cli`,
        [],
        { totalMs: 40, idleMs: 500 },
      ).catch((error: unknown) => error),
    )

    expect(observed).toBeInstanceOf(RuntimeAssetTimeoutError)
    expect((observed as RuntimeAssetTimeoutError).kind).toBe('total')
  })

  test('a non-ok full download returns its status without throwing', async () => {
    const fetchImpl = (async (input: string | URL | Request) => {
      if (String(input).includes('/chunks/')) return new Response('missing', { status: 404 })
      return new Response('unavailable', { status: 503 })
    }) as unknown as typeof fetch

    const result = await fetchArtifact(
      fetchImpl,
      BASE,
      TOKEN,
      'cli',
      '0'.repeat(64),
      `${BASE}/cli`,
      [],
      TIMEOUTS,
    )

    expect(result).toEqual({ status: 503 })
  })

  test('a stalled chunk response falls back to the full download', async () => {
    const body = Buffer.concat([Buffer.alloc(8, 'a'), Buffer.alloc(8, 'b')])
    const first = body.subarray(0, 8)
    const second = body.subarray(8, 16)
    const chunks = [sha(first), sha(second)]
    const dir = await mkdtemp(join(tmpdir(), 'runtime-asset-download-'))
    dirs.push(dir)
    const localPath = join(dir, 'kortix')
    await Bun.write(localPath, first)

    let cancelled = false
    const calls: string[] = []
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input)
      calls.push(url)
      if (url.endsWith('/chunks/cli')) {
        return Response.json({
          sha256: sha(body),
          size: body.length,
          chunk_size: 8,
          chunks,
        })
      }
      if (url.includes('/chunk/')) {
        return new Response(stalledStream(second.subarray(0, 2), () => (cancelled = true)))
      }
      if (url.endsWith('/cli')) return new Response(body)
      return new Response('unexpected', { status: 500 })
    }) as unknown as typeof fetch

    const result = await settlesWithin(
      fetchArtifact(
        fetchImpl,
        BASE,
        TOKEN,
        'cli',
        sha(body),
        `${BASE}/cli`,
        [localPath],
        { totalMs: 2000, idleMs: 25 },
      ),
    )
    await pause(0)

    expect('bytes' in result).toBe(true)
    if ('bytes' in result) expect(Buffer.compare(result.bytes, body)).toBe(0)
    expect(cancelled).toBe(true)
    expect(calls.some((url) => url.includes('/chunk/'))).toBe(true)
    expect(calls).toContain(`${BASE}/cli`)
  })
})

describe('fetchJson', () => {
  test('reads a slow JSON response while bytes keep arriving', async () => {
    const payload = {
      hash: 'abc123',
      files: [{ path: 'kortix-system/SKILL.md', content: 'x'.repeat(64) }],
    }
    const body = new TextEncoder().encode(JSON.stringify(payload))
    const fetchImpl = (async () =>
      new Response(pacedStream(body, 12, 5))) as unknown as typeof fetch

    const parsed = await settlesWithin(
      fetchJson<typeof payload>(fetchImpl, `${BASE}/managed-skills`, TOKEN, {
        totalMs: 2000,
        idleMs: 30,
      }),
    )

    expect(parsed).toEqual(payload)
  })
})
