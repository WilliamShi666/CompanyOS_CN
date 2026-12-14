import { afterEach, describe, expect, test } from 'bun:test'
import { CONTROL_PROXY_PLACEHOLDER_TOKEN } from '@/lib/control-proxy/constants'
import {
  controlProxyGitConfigEnv,
  resolveControlProxyGitConfig,
} from '@/lib/control-proxy/git-config'
import {
  controlProxyBaseUrl,
  controlProxyReady,
  startControlProxy,
  stopControlProxy,
} from '@/services/control-proxy'

interface CapturedRequest {
  method: string
  path: string
  authorization: string | null
  customHeader: string | null
  body: string
}

const upstreamServers: Array<ReturnType<typeof Bun.serve>> = []

function startUpstream(): { base: string; captured: CapturedRequest[] } {
  const captured: CapturedRequest[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      captured.push({
        method: req.method,
        path: `${url.pathname}${url.search}`,
        authorization: req.headers.get('authorization'),
        customHeader: req.headers.get('x-test-header'),
        body: req.method === 'GET' || req.method === 'HEAD' ? '' : await req.text(),
      })
      return Response.json({ ok: true, path: url.pathname })
    },
  })
  upstreamServers.push(server)
  return { base: `http://127.0.0.1:${server.port}`, captured }
}

function basicAuth(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
}

afterEach(() => {
  stopControlProxy()
  while (upstreamServers.length > 0) upstreamServers.pop()?.stop(true)
})

describe('control proxy', () => {
  test('accepts the placeholder token and injects the real session token upstream', async () => {
    const upstream = startUpstream()
    const proxyBase = startControlProxy(0, `${upstream.base}/v1`, 'kortix_sb_real_session_token')
    expect(proxyBase).toBeTruthy()
    expect(controlProxyBaseUrl()).toBe(proxyBase)
    expect(controlProxyReady()).toBe(true)

    const res = await fetch(`${proxyBase}/v1/workspaces?limit=2`, {
      headers: {
        authorization: `Bearer ${CONTROL_PROXY_PLACEHOLDER_TOKEN}`,
        'x-test-header': 'kept',
      },
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, path: '/v1/workspaces' })
    expect(upstream.captured).toEqual([
      {
        method: 'GET',
        path: '/v1/workspaces?limit=2',
        authorization: 'Bearer kortix_sb_real_session_token',
        customHeader: 'kept',
        body: '',
      },
    ])
  })

  test('accepts git basic auth with the placeholder password and forwards POST bodies', async () => {
    const upstream = startUpstream()
    const proxyBase = startControlProxy(0, `${upstream.base}/v1`, 'kortix_sb_real_session_token')

    const res = await fetch(`${proxyBase}/v1/workspaces/proj-1/git-token`, {
      method: 'POST',
      headers: {
        authorization: basicAuth('x-access-token', CONTROL_PROXY_PLACEHOLDER_TOKEN),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ scope: 'push' }),
    })

    expect(res.status).toBe(200)
    expect(upstream.captured).toHaveLength(1)
    expect(upstream.captured[0]).toMatchObject({
      method: 'POST',
      path: '/v1/workspaces/proj-1/git-token',
      authorization: 'Bearer kortix_sb_real_session_token',
      body: '{"scope":"push"}',
    })
  })

  test('rejects missing or wrong credentials without reaching upstream', async () => {
    const upstream = startUpstream()
    const proxyBase = startControlProxy(0, `${upstream.base}/v1`, 'kortix_sb_real_session_token')

    const missing = await fetch(`${proxyBase}/v1/workspaces`)
    expect(missing.status).toBe(401)

    const wrongBearer = await fetch(`${proxyBase}/v1/workspaces`, {
      headers: { authorization: 'Bearer kortix_sb_real_session_token' },
    })
    expect(wrongBearer.status).toBe(401)

    const wrongBasic = await fetch(`${proxyBase}/v1/workspaces`, {
      headers: { authorization: basicAuth('x-access-token', 'wrong-password') },
    })
    expect(wrongBasic.status).toBe(401)
    expect(upstream.captured).toHaveLength(0)
  })

  test('rejects paths outside /v1 and traversal attempts', async () => {
    const upstream = startUpstream()
    const proxyBase = startControlProxy(0, `${upstream.base}/v1`, 'kortix_sb_real_session_token')
    const headers = { authorization: `Bearer ${CONTROL_PROXY_PLACEHOLDER_TOKEN}` }

    for (const path of ['/workspaces', '/v2/workspaces', '/v1//workspaces', '/v1/%2e%2e/secret']) {
      const res = await fetch(`${proxyBase}${path}`, { headers })
      expect(res.status).toBe(400)
    }
    expect(upstream.captured).toHaveLength(0)
  })
})

describe('control proxy git config', () => {
  test('rewrites the canonical git proxy prefix to loopback and adds placeholder auth', () => {
    const config = resolveControlProxyGitConfig(
      'https://api.example.test/v1',
      'http://127.0.0.1:4322',
      CONTROL_PROXY_PLACEHOLDER_TOKEN,
    )
    expect(config).toEqual({
      canonicalRepoPrefix: 'https://api.example.test/v1/git/',
      loopbackOrigin: 'http://127.0.0.1:4322',
      loopbackRepoPrefix: 'http://127.0.0.1:4322/v1/git/',
      placeholderToken: CONTROL_PROXY_PLACEHOLDER_TOKEN,
    })

    const env = controlProxyGitConfigEnv(config)
    const expectedBasic = Buffer.from(`x-access-token:${CONTROL_PROXY_PLACEHOLDER_TOKEN}`).toString('base64')
    expect(env).toEqual({
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'url.http://127.0.0.1:4322/v1/git/.insteadOf',
      GIT_CONFIG_VALUE_0: 'https://api.example.test/v1/git/',
      GIT_CONFIG_KEY_1: 'http.http://127.0.0.1:4322/.extraheader',
      GIT_CONFIG_VALUE_1: `Authorization: Basic ${expectedBasic}`,
    })
  })

  test('returns null for missing or malformed upstream/proxy values', () => {
    expect(resolveControlProxyGitConfig(undefined, 'http://127.0.0.1:4322')).toBeNull()
    expect(resolveControlProxyGitConfig('https://api.example.test/v1', undefined)).toBeNull()
    expect(resolveControlProxyGitConfig('https://api.example.test', 'http://127.0.0.1:4322')).toBeNull()
    expect(resolveControlProxyGitConfig('https://api.example.test/v1', 'http://10.0.0.5:4322')).toBeNull()
    expect(resolveControlProxyGitConfig('https://api.example.test/v1', 'https://127.0.0.1:4322')).toBeNull()
  })
})
