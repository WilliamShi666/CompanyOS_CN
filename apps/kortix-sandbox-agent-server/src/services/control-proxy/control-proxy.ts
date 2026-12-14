import { logger } from '@/lib/log/logger'
import {
  CONTROL_PROXY_PLACEHOLDER_TOKEN,
  isLoopbackHostname,
} from '@/lib/control-proxy/constants'
import { deriveControlProxyUpstreamRoot } from '@/lib/control-proxy/git-config'

type ProxyState = {
  upstreamRoot: string | null
  token: string | null
}

const state: ProxyState = {
  upstreamRoot: null,
  token: null,
}

let server: ReturnType<typeof Bun.serve> | null = null
let boundPort = 0

const JSON_HEADERS = { 'content-type': 'application/json' }

const STRIP_REQ_HEADERS = new Set([
  'host',
  'authorization',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'content-encoding',
  'accept-encoding',
])

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...headers },
  })
}

function nonEmpty(value: string | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

export function normalizeControlProxyUpstream(apiUrl: string): string | null {
  return deriveControlProxyUpstreamRoot(apiUrl)
}

/**
 * Update the live session credential and canonical API base. A missing or
 * invalid value clears that half of the state, so the proxy fails closed.
 */
export function setControlProxyAuth(token: string | undefined, apiUrl?: string | undefined): void {
  state.token = nonEmpty(token)
  if (apiUrl !== undefined) {
    state.upstreamRoot = nonEmpty(apiUrl)
      ? normalizeControlProxyUpstream(apiUrl as string)
      : null
  }
}

export function controlProxyBaseUrl(): string | null {
  return server && boundPort > 0 ? `http://127.0.0.1:${boundPort}` : null
}

export function controlProxyListeningPort(): number | null {
  return server && boundPort > 0 ? boundPort : null
}

export function controlProxyReady(): boolean {
  return Boolean(server && state.token && state.upstreamRoot)
}

function authHeaderMatches(header: string | null): boolean {
  if (!header) return false
  const match = /^(\S+)\s+(.+)$/.exec(header.trim())
  if (!match) return false
  const scheme = match[1]!.toLowerCase()
  const value = match[2]!.trim()
  if (scheme === 'bearer') return value === CONTROL_PROXY_PLACEHOLDER_TOKEN
  if (scheme !== 'basic') return false

  let decoded: string
  try {
    decoded = Buffer.from(value, 'base64').toString('utf8')
  } catch {
    return false
  }
  const separator = decoded.indexOf(':')
  if (separator <= 0) return false
  return decoded.slice(separator + 1) === CONTROL_PROXY_PLACEHOLDER_TOKEN
}

function validateRequestHost(req: Request, url: URL): boolean {
  if (url.username || url.password) return false
  if (!isLoopbackHostname(url.hostname)) return false
  const hostHeader = req.headers.get('host')?.trim()
  if (!hostHeader) return true
  let hostUrl: URL
  try {
    hostUrl = new URL(`http://${hostHeader}`)
  } catch {
    return false
  }
  if (hostUrl.username || hostUrl.password || hostUrl.pathname !== '/') return false
  return isLoopbackHostname(hostUrl.hostname)
}

function validateForwardPath(pathname: string): string | null {
  if (pathname !== '/v1' && !pathname.startsWith('/v1/')) return 'path must start with /v1'
  if (pathname.includes('//')) return 'duplicate slashes are not allowed'

  let decoded = pathname
  for (let round = 0; round < 4; round += 1) {
    if (decoded.includes('\\')) return 'backslashes are not allowed'
    if (decoded.split('/').some((segment) => segment === '.' || segment === '..')) {
      return 'dot segments are not allowed'
    }
    let next: string
    try {
      next = decodeURIComponent(decoded)
    } catch {
      return 'invalid path encoding'
    }
    if (next === decoded) break
    decoded = next
  }
  if (decoded.includes('\\')) return 'backslashes are not allowed'
  if (decoded.split('/').some((segment) => segment === '.' || segment === '..')) {
    return 'dot segments are not allowed'
  }
  return null
}

async function handleRequest(req: Request): Promise<Response> {
  const upstreamRoot = state.upstreamRoot
  const token = state.token
  if (!upstreamRoot || !token) {
    return jsonResponse(503, { error: 'control proxy not ready' })
  }

  const inUrl = new URL(req.url)
  if (!validateRequestHost(req, inUrl)) {
    return jsonResponse(400, { error: 'invalid control proxy host' })
  }
  if (!authHeaderMatches(req.headers.get('authorization'))) {
    return jsonResponse(
      401,
      { error: 'unauthorized' },
      { 'www-authenticate': 'Basic realm="Kortix"' },
    )
  }

  const pathError = validateForwardPath(inUrl.pathname)
  if (pathError) {
    return jsonResponse(400, { error: pathError })
  }

  const target = `${upstreamRoot}${inUrl.pathname}${inUrl.search}`
  const headers = new Headers()
  req.headers.forEach((value, key) => {
    if (!STRIP_REQ_HEADERS.has(key.toLowerCase())) headers.set(key, value)
  })
  headers.set('authorization', `Bearer ${token}`)
  headers.set('accept-encoding', 'identity')

  try {
    const body = req.body ?? undefined
    const init: RequestInit & { duplex?: 'half'; timeout?: false } = {
      method: req.method,
      headers,
      body,
      redirect: 'manual',
      timeout: false,
      signal: req.signal,
    }
    if (body) init.duplex = 'half'

    const upstreamRes = await fetch(target, init)
    const outHeaders = new Headers()
    upstreamRes.headers.forEach((value, key) => {
      const lower = key.toLowerCase()
      if (
        lower === 'transfer-encoding' ||
        lower === 'connection' ||
        lower === 'content-encoding' ||
        lower === 'content-length' ||
        lower === 'keep-alive'
      ) {
        return
      }
      outHeaders.append(key, value)
    })

    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: outHeaders,
    })
  } catch (err) {
    logger.warn('[control-proxy] upstream error', {
      target,
      err: (err as Error).message,
    })
    return jsonResponse(502, { error: 'control proxy upstream error' })
  }
}

export function startControlProxy(
  port: number,
  apiUrl?: string,
  token?: string,
): string | null {
  if (apiUrl !== undefined) {
    setControlProxyAuth(token, apiUrl)
  } else if (token !== undefined) {
    setControlProxyAuth(token)
  }

  if (server) return controlProxyBaseUrl()

  try {
    server = Bun.serve({
      port,
      hostname: '127.0.0.1',
      idleTimeout: 0,
      maxRequestBodySize: 2 * 1024 * 1024 * 1024,
      fetch: handleRequest,
    })
    boundPort = server.port ?? port
    logger.info('[control-proxy] listening', {
      port: boundPort,
      hasUpstream: Boolean(state.upstreamRoot),
      hasToken: Boolean(state.token),
    })
    return controlProxyBaseUrl()
  } catch (err) {
    logger.warn('[control-proxy] failed to start', {
      port,
      err: (err as Error).message,
    })
    server = null
    boundPort = 0
    return null
  }
}

export function stopControlProxy(): void {
  try {
    server?.stop(true)
  } catch {}
  server = null
  boundPort = 0
  state.token = null
  state.upstreamRoot = null
}
