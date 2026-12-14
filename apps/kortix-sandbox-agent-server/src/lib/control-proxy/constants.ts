export const CONTROL_PROXY_DEFAULT_PORT = 4322
export const CONTROL_PROXY_PORT_ENV = 'KORTIX_CONTROL_PROXY_PORT'
export const CONTROL_PROXY_TOKEN_ENV = 'KORTIX_CONTROL_PROXY_TOKEN'
export const CONTROL_PROXY_PLACEHOLDER_TOKEN = 'kortix-control-proxy-placeholder'

export function controlProxyConfiguredPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[CONTROL_PROXY_PORT_ENV]?.trim()
  const parsed = raw ? Number(raw) : CONTROL_PROXY_DEFAULT_PORT
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : CONTROL_PROXY_DEFAULT_PORT
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1')
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1'
}

export function parseLoopbackHttpUrl(value: string): URL | null {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:') return null
  if (parsed.username || parsed.password) return null
  if (!isLoopbackHostname(parsed.hostname)) return null
  return parsed
}
