import {
  CONTROL_PROXY_PLACEHOLDER_TOKEN,
  parseLoopbackHttpUrl,
} from './constants'

export interface ControlProxyGitConfig {
  canonicalRepoPrefix: string
  loopbackOrigin: string
  loopbackRepoPrefix: string
  placeholderToken: string
}

function stripTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, '')
}

/**
 * Derive the canonical API root from the sandbox `KORTIX_API_URL` value.
 * `https://api.example/v1` -> `https://api.example`
 * `https://api.example/prefix/v1` -> `https://api.example/prefix`
 */
export function deriveControlProxyUpstreamRoot(apiUrl: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(apiUrl)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
  if (parsed.username || parsed.password) return null
  if (parsed.search || parsed.hash) return null

  let pathname = stripTrailingSlashes(parsed.pathname)
  if (pathname.endsWith('/v1/router')) {
    pathname = pathname.slice(0, -'/v1/router'.length)
  } else if (pathname.endsWith('/v1')) {
    pathname = pathname.slice(0, -'/v1'.length)
  } else {
    return null
  }
  return `${parsed.origin}${pathname}`.replace(/\/+$/, '')
}

export function canonicalGitProxyPrefix(apiUrl: string): string | null {
  const root = deriveControlProxyUpstreamRoot(apiUrl)
  return root ? `${root}/v1/git/` : null
}

export function resolveControlProxyGitConfig(
  canonicalApiUrl: string | undefined,
  controlProxyBaseUrl: string | undefined,
  placeholderToken: string = CONTROL_PROXY_PLACEHOLDER_TOKEN,
): ControlProxyGitConfig | null {
  if (!canonicalApiUrl || !controlProxyBaseUrl) return null
  const canonicalRepoPrefix = canonicalGitProxyPrefix(canonicalApiUrl)
  if (!canonicalRepoPrefix) return null

  const proxyUrl = parseLoopbackHttpUrl(controlProxyBaseUrl)
  if (!proxyUrl) return null
  const proxyPath = proxyUrl.pathname.replace(/\/+$/, '')
  if (proxyPath && proxyPath !== '') return null

  const loopbackOrigin = proxyUrl.origin
  return {
    canonicalRepoPrefix,
    loopbackOrigin,
    loopbackRepoPrefix: `${loopbackOrigin}/v1/git/`,
    placeholderToken,
  }
}

export function controlProxyGitConfigEntries(
  config: ControlProxyGitConfig | null,
  gitUsername = 'x-access-token',
): Array<[string, string]> {
  if (!config) return []
  const encoded = Buffer.from(`${gitUsername}:${config.placeholderToken}`).toString('base64')
  return [
    [`url.${config.loopbackRepoPrefix}.insteadOf`, config.canonicalRepoPrefix],
    [`http.${config.loopbackOrigin}/.extraheader`, `Authorization: Basic ${encoded}`],
  ]
}

export function controlProxyGitConfigEnv(
  config: ControlProxyGitConfig | null,
  startIndex = 0,
): Record<string, string> {
  const entries = controlProxyGitConfigEntries(config)
  if (entries.length === 0) return {}
  const env: Record<string, string> = {
    GIT_CONFIG_COUNT: String(startIndex + entries.length),
  }
  for (const [offset, [key, value]] of entries.entries()) {
    const index = startIndex + offset
    env[`GIT_CONFIG_KEY_${index}`] = key
    env[`GIT_CONFIG_VALUE_${index}`] = value
  }
  return env
}
