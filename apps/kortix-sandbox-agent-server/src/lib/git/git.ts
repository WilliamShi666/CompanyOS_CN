import { spawn } from 'node:child_process'
import { mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

import {
  CONTROL_PROXY_TOKEN_ENV,
  isLoopbackHostname,
} from '../control-proxy/constants'
import type { Config } from '../config/config'
import { logger } from '../log/logger'

export type ExecResult = { code: number; stdout: string; stderr: string }
type GitIdentityConfig = Pick<Config, 'gitUserName' | 'gitUserEmail'>

export function execGit(
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: opts.cwd,
      env: {
        ...process.env,
        ...opts.env,
        GIT_TERMINAL_PROMPT: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    // Hard wall-clock ceiling per invocation. http.lowSpeed aborts a stalled
    // TRANSFER, but a hang during connect/TLS (before any bytes) wouldn't trip
    // it — without this a single `git clone` could block forever and wedge the
    // whole materialize. On timeout we SIGKILL and surface a transient-looking
    // error so the caller's retry loop picks it up.
    let timer: ReturnType<typeof setTimeout> | undefined
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        stderr += `\n[execGit] killed: exceeded ${opts.timeoutMs}ms (Connection timed out)`
        child.kill('SIGKILL')
      }, opts.timeoutMs)
    }
    child.stdout?.on('data', (d) => (stdout += d.toString()))
    child.stderr?.on('data', (d) => (stderr += d.toString()))
    child.on('error', (e) => { if (timer) clearTimeout(timer); reject(e) })
    child.on('close', (code) => { if (timer) clearTimeout(timer); resolve({ code: code ?? 0, stdout, stderr }) })
  })
}

/**
 * Run a git command for the file API (list `ignored`, status). Like execGit but
 * exported, with optional stdin (for `git check-ignore --stdin`) and a sane
 * default timeout. Never throws on non-zero exit — returns the result so callers
 * can treat "not a git repo" / no-match as empty rather than an error.
 */
export function runGit(
  args: string[],
  opts: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<ExecResult> {
  const timeoutMs = opts.timeoutMs ?? 10_000
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env, GIT_TERMINAL_PROMPT: '0' },
      stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timer: ReturnType<typeof setTimeout> | undefined
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        stderr += `\n[runGit] killed: exceeded ${timeoutMs}ms`
        child.kill('SIGKILL')
      }, timeoutMs)
    }
    child.stdout?.on('data', (d) => (stdout += d.toString()))
    child.stderr?.on('data', (d) => (stderr += d.toString()))
    child.on('error', (e) => { if (timer) clearTimeout(timer); reject(e) })
    child.on('close', (code) => { if (timer) clearTimeout(timer); resolve({ code: code ?? 0, stdout, stderr }) })
    if (opts.input !== undefined) {
      // git may exit before it reads stdin: `check-ignore` outside a git
      // repository exits 128 at once. The write then fails with EPIPE, and on
      // Bun 1.4 an unhandled pipe error exits the daemon. The exit code above
      // already carries the result, so the pipe error is dropped.
      child.stdin?.on('error', () => {})
      child.stdin?.end(opts.input)
    }
  })
}

export function buildGitIdentityEnv(cfg: GitIdentityConfig): NodeJS.ProcessEnv {
  return {
    GIT_AUTHOR_NAME: cfg.gitUserName,
    GIT_AUTHOR_EMAIL: cfg.gitUserEmail,
    GIT_COMMITTER_NAME: cfg.gitUserName,
    GIT_COMMITTER_EMAIL: cfg.gitUserEmail,
  }
}

async function configureGitValue(
  prefixArgs: string[],
  configArgs: string[],
  key: string,
  value: string,
  opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  const current = await execGit([...prefixArgs, 'config', ...configArgs, '--get', key], opts)
  if (current.code === 0 && current.stdout.trim()) return

  const set = await execGit([...prefixArgs, 'config', ...configArgs, key, value], opts)
  if (set.code !== 0) {
    throw new Error(`git config ${key} failed: ${set.stderr || set.stdout}`)
  }
}

export async function configureGlobalGitIdentity(
  cfg: GitIdentityConfig,
  home: string,
): Promise<void> {
  await mkdir(home, { recursive: true })
  const env = { HOME: home }
  await configureGitValue([], ['--global'], 'user.name', cfg.gitUserName, { env })
  await configureGitValue([], ['--global'], 'user.email', cfg.gitUserEmail, { env })
  logger.info('[git] configured default global identity', { home, name: cfg.gitUserName, email: cfg.gitUserEmail })
}

/**
 * Per-(target,identity) memo so repeated boots (or test runs) skip the
 * redundant `git config` subprocess spawns. Keying on the resolved values
 * means a config change invalidates the memo automatically.
 */
const repoIdentityMemo = new Map<string, string>()

export async function configureRepoGitIdentity(cfg: GitIdentityConfig, target: string): Promise<void> {
  const key = `${target}\0${cfg.gitUserName}\0${cfg.gitUserEmail}`
  if (repoIdentityMemo.get(target) === key) return
  // Git refuses concurrent writes to the same .git/config (lockfile), so the
  // two values run serially. The wins here are (a) the memo, which skips both
  // on a repeat boot, and (b) running them in `--local` not via the slower
  // `--global` path.
  await configureGitValue(['-C', target], ['--local'], 'user.name', cfg.gitUserName)
  await configureGitValue(['-C', target], ['--local'], 'user.email', cfg.gitUserEmail)
  repoIdentityMemo.set(target, key)
  logger.info('[git] configured default repo identity', { target, name: cfg.gitUserName, email: cfg.gitUserEmail })
}

export async function configureSafeDirectory(target: string): Promise<void> {
  const current = await execGit(['config', '--global', '--get-all', 'safe.directory'])
  if (current.code === 0) {
    const entries = current.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
    if (entries.includes(target) || entries.includes('*')) return
  }

  const set = await execGit(['config', '--global', '--add', 'safe.directory', target])
  if (set.code !== 0) {
    throw new Error(`git config safe.directory failed: ${set.stderr || set.stdout}`)
  }
  logger.info('[git] configured safe git directory', { target })
}

/** Build auth args only for the Kortix Git proxy. */
export function buildGitAuthArgs(
  repoUrl: string | undefined,
  token: string | undefined,
): string[] {
  if (!token || !repoUrl || !/\/v1\/git\//.test(repoUrl)) return []

  const parsed = new URL(repoUrl)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return []
  const authOrigin = `${parsed.protocol}//${parsed.host}`

  const headerValue = Buffer.from(`x-access-token:${token}`).toString('base64')
  const header = `AUTHORIZATION: basic ${headerValue}`
  return [
    '-c',
    `http.${authOrigin}/.extraheader=${header}`,
    '-c',
    `http.extraheader=${header}`,
  ]
}

export interface CloneCredential {
  username: string
  token: string
}

export function parseGitCredentialRequestUrl(raw: string): string | null {
  const fields: Record<string, string> = {}
  for (const line of raw.split(/\r?\n/)) {
    const separator = line.indexOf('=')
    if (separator <= 0) continue
    fields[line.slice(0, separator)] = line.slice(separator + 1)
  }
  if (fields.url?.startsWith('http://') || fields.url?.startsWith('https://')) {
    return fields.url
  }
  if (!fields.protocol || !fields.host) return null
  const path = fields.path ? `/${fields.path.replace(/^\/+/, '')}` : ''
  return `${fields.protocol}://${fields.host}${path}`
}

function canonicalGitUrl(value: string): string | null {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    url.pathname = url.pathname.replace(/\/+$/, '')
    return url.toString().replace(/\/$/, '')
  } catch {
    return null
  }
}

function gitProxyProjectFromPath(pathname: string): string | null {
  const match = /^\/v1\/git\/([^/]+?)(?:\.git)?\/?$/i.exec(pathname)
  if (!match?.[1]) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    return null
  }
}

function controlProxyOrigin(env: NodeJS.ProcessEnv): string | null {
  if (!env[CONTROL_PROXY_TOKEN_ENV]?.trim()) return null
  const apiUrl = env.KORTIX_API_URL?.trim()
  if (!apiUrl) return null
  try {
    const parsed = new URL(apiUrl)
    if (parsed.protocol !== 'http:' || !isLoopbackHostname(parsed.hostname)) return null
    if (parsed.username || parsed.password) return null
    return parsed.origin
  } catch {
    return null
  }
}

function isControlProxyRequest(requestUrl: string, env: NodeJS.ProcessEnv): boolean {
  const proxyOrigin = controlProxyOrigin(env)
  if (!proxyOrigin) return false
  try {
    const request = new URL(requestUrl)
    return request.protocol === 'http:' && request.origin === proxyOrigin
  } catch {
    return false
  }
}

function credentialForGitRequest(
  cfg: Config,
  requestUrl: string,
  env: NodeJS.ProcessEnv,
): CloneCredential | undefined {
  if (!cfg.projectId) return undefined

  const proxyOrigin = controlProxyOrigin(env)
  if (proxyOrigin) {
    try {
      const request = new URL(requestUrl)
      if (
        request.protocol === 'http:' &&
        request.origin === proxyOrigin &&
        gitProxyProjectFromPath(request.pathname) === cfg.projectId
      ) {
        const placeholder = env[CONTROL_PROXY_TOKEN_ENV]?.trim()
        return placeholder ? { username: 'x-access-token', token: placeholder } : undefined
      }
    } catch {
      return undefined
    }
  }

  if (!cfg.apiUrl || !cfg.sandboxToken) return undefined
  const expected = canonicalGitUrl(cfg.repoUrl ?? '')
  const requested = canonicalGitUrl(requestUrl)
  if (!expected || !requested || expected !== requested) return undefined
  return { username: 'x-access-token', token: cfg.sandboxToken }
}

export async function gitWithAuth(
  credential: CloneCredential | undefined,
  repoUrl: string | undefined,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number } = {},
): Promise<ExecResult> {
  return execGit([
    ...buildGitAuthArgs(repoUrl, credential?.token),
    ...args,
  ], opts)
}

export async function resolveCloneCredential(
  cfg: Config,
  opts: { requestUrl?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<CloneCredential | undefined> {
  const env = opts.env ?? process.env
  // A loopback control-proxy request is answered from its own capability
  // token; it does not need the canonical repo URL in the caller's environment.
  // Non-loopback requests still go through the direct-origin refusal below.
  if (opts.requestUrl && isControlProxyRequest(opts.requestUrl, env)) {
    return credentialForGitRequest(cfg, opts.requestUrl, env)
  }
  // No configured remote: the caller works on the checkout's own origin, and
  // buildGitAuthArgs only ever attaches a credential to the Kortix Git proxy,
  // so there is nothing to resolve and nothing to refuse. This is the shape
  // the refresh/pull routes rely on: a materialized repo with no repoUrl in
  // env answers its own origin (or 409s when it is not materialized), it does
  // not turn the credential boundary into a 500.
  if (!cfg.repoUrl) return undefined
  if (
    !/\/v1\/git\//.test(cfg.repoUrl) &&
    !cfg.repoUrl.startsWith('/') &&
    !cfg.repoUrl.startsWith('file:')
  ) {
    throw new Error('direct Git origins are refused; KORTIX_REPO_URL must use the Kortix Git proxy')
  }
  if (!cfg.projectId) return undefined
  if (opts.requestUrl) {
    return credentialForGitRequest(cfg, opts.requestUrl, env)
  }
  if (cfg.apiUrl && cfg.sandboxToken) {
    return { username: 'x-access-token', token: cfg.sandboxToken }
  }

  const proxyOrigin = controlProxyOrigin(env)
  if (proxyOrigin && cfg.apiUrl) {
    try {
      const api = new URL(cfg.apiUrl)
      if (api.origin === proxyOrigin) {
        const placeholder = env[CONTROL_PROXY_TOKEN_ENV]?.trim()
        return placeholder ? { username: 'x-access-token', token: placeholder } : undefined
      }
    } catch {}
  }
  return undefined
}

/**
 * Configure git so that *any* push/fetch the agent runs against the project's
 * managed remote authenticates with zero setup — the same credential the
 * daemon receives as KORTIX_TOKEN at session start.
 *
 * Mechanism: a git credential helper pointed back at this very binary
 * (`kortix-agent git-credential`). When git needs a credential for the repo
 * host it execs the helper, which returns KORTIX_TOKEN without storing it in
 * `.git/config`.
 *
 * Scoped to the repo's origin host so it never fires for unrelated hosts.
 */
function deriveAuthHost(repoUrl: string): string | null {
  try {
    const parsed = new URL(repoUrl)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return null
  }
}

// The compiled daemon binary is its own credential helper. In dev (`bun run
// src/main.ts`) execPath is `bun`, which can't re-dispatch the subcommand — but
// credential help is only needed in the real sandbox, where execPath is the
// baked /usr/local/bin/kortix-agent.
function credentialHelperSpec(): string {
  return `!'${process.execPath}' git-credential`
}

export async function configureGitCredentialHelper(
  cfg: Config,
  home: string,
  opts: { extraHosts?: readonly string[] } = {},
): Promise<void> {
  if (!cfg.repoUrl || !cfg.projectId || !cfg.sandboxToken) return
  const host = deriveAuthHost(cfg.repoUrl)
  if (!host) return
  const username = (await resolveCloneCredential(cfg))?.username ?? 'x-access-token'
  const hosts = [host, ...normalizeExtraAuthHosts(opts.extraHosts)]

  const env = { HOME: home }
  for (const targetHost of hosts) {
    // `--replace-all` keeps re-boots idempotent instead of appending duplicate
    // helper lines (which git would chain, slowing every credential lookup).
    const setHelper = await execGit(
      ['config', '--global', '--replace-all', `credential.${targetHost}.helper`, credentialHelperSpec()],
      { env },
    )
    if (setHelper.code !== 0) {
      logger.warn('[git] failed to configure credential helper', {
        host: targetHost,
        stderr: setHelper.stderr.slice(0, 200),
      })
      continue
    }
    // Pin the username so git doesn't prompt for it when the remote URL carries
    // no userinfo (GitHub expects the literal `x-access-token`).
    await execGit(
      ['config', '--global', '--replace-all', `credential.${targetHost}.username`, username],
      { env },
    )
    logger.info('[git] configured managed credential helper (global)', { host: targetHost })
  }
}

/**
 * Configure the SAME credential helper at the repo level (`--local`). The
 * global config only fires when git runs with HOME=<agent home>; a shell
 * with a different HOME (e.g. a root `bash` tool call defaulting to /root) would
 * miss it and `git push` would fall back to a username prompt and fail.
 * Repo-local config lives in `<repo>/.git/config` and is HOME-independent, so
 * `git -C <repo> push` authenticates no matter who/where invokes it. Must run
 * after the repo is materialized.
 */
export async function configureRepoCredentialHelper(
  cfg: Config,
  target: string,
  opts: { extraHosts?: readonly string[] } = {},
): Promise<void> {
  if (!cfg.repoUrl || !cfg.projectId || !cfg.sandboxToken) return
  if (!(await pathExists(`${target}/.git`))) return
  const host = deriveAuthHost(cfg.repoUrl)
  if (!host) return
  const username = (await resolveCloneCredential(cfg))?.username ?? 'x-access-token'
  const hosts = [host, ...normalizeExtraAuthHosts(opts.extraHosts)]

  for (const targetHost of hosts) {
    const setHelper = await execGit(
      ['-C', target, 'config', '--local', '--replace-all', `credential.${targetHost}.helper`, credentialHelperSpec()],
    )
    if (setHelper.code !== 0) {
      logger.warn('[git] failed to configure repo-local credential helper', {
        host: targetHost,
        stderr: setHelper.stderr.slice(0, 200),
      })
      continue
    }
    await execGit(
      ['-C', target, 'config', '--local', '--replace-all', `credential.${targetHost}.username`, username],
    )
    logger.info('[git] configured managed credential helper (repo-local)', { host: targetHost, target })
  }
}

function normalizeExtraAuthHosts(hosts: readonly string[] | undefined): string[] {
  if (!hosts?.length) return []
  const out: string[] = []
  for (const raw of hosts) {
    try {
      const parsed = new URL(raw)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
      if (!isLoopbackHostname(parsed.hostname)) continue
      if (parsed.username || parsed.password) continue
      out.push(parsed.origin)
    } catch {}
  }
  return [...new Set(out)]
}

/**
 * Git credential-helper entrypoint (`kortix-agent git-credential <action>`).
 * Implements the read side of git's credential protocol: on `get` it resolves
 * the session token and writes `username`/`password` to stdout. Every other
 * action (`store`, `erase`) is a no-op. The helper persists nothing.
 */
export async function runGitCredentialHelper(
  cfg: Config,
  action: string | undefined,
): Promise<number> {
  if (action !== 'get') return 0
  // Drain stdin (git feeds protocol=…\nhost=…\npath=…). The request URL decides
  // whether a loopback control proxy request gets the placeholder or a canonical
  // request gets the real session token.
  const request = await readAllStdin().catch(() => '')
  const requestUrl = parseGitCredentialRequestUrl(request)

  const output = await resolveGitCredentialOutput(cfg, requestUrl ?? undefined)
  if (output) process.stdout.write(output)
  return 0
}

/**
 * Core of the credential helper, split out so it's testable without touching
 * process stdin/stdout: resolve a push/clone token and format git's expected
 * `username`/`password` reply. Returns null when no credential is available
 * (git then falls back to its other helpers / prompts).
 */
export async function resolveGitCredentialOutput(
  cfg: Config,
  requestUrl?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  let credential: CloneCredential | undefined
  try {
    credential = await resolveCloneCredential(cfg, { requestUrl, env })
  } catch (err) {
    logger.warn('[git] credential helper could not resolve token', {
      err: err instanceof Error ? err.message : String(err),
    })
    return null
  }
  if (!credential) return null
  return `username=${credential.username}\npassword=${credential.token}\n`
}

function readAllStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = ''
    const stdin = process.stdin
    if (stdin.isTTY) {
      resolve('')
      return
    }
    stdin.setEncoding('utf8')
    stdin.on('data', (chunk) => (data += chunk))
    stdin.on('end', () => resolve(data))
    stdin.on('error', () => resolve(data))
    // Guard against a helper invoked with no stdin attached.
    stdin.on('close', () => resolve(data))
  })
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * The workspace's PARENT directory is not writable by the daemon: /workspace
 * sits directly under the root-owned `/` and the daemon runs as the
 * unprivileged runtime user. Materialization therefore must never create a
 * sibling of `target` or replace the `target` directory node itself (both
 * `rename(tmp, target)` and `rm(target)` mutate dirents in the parent). All
 * staging happens INSIDE `target`, and a finished stage is swapped in by
 * replacing target's CONTENTS — same-filesystem renames that only need write
 * access to `target`, which the runtime user owns.
 */
export async function createStagePath(target: string, kind: string): Promise<string> {
  await mkdir(target, { recursive: true })
  return join(target, `.kortix-${kind}-${process.pid}-${Date.now()}`)
}

export type RepoInfo = {
  path: string
  branch: string | null
  commit: string | null
  remoteUrl: string | null
}

/**
 * Read branch/commit/remote for a materialized repo.
 *
 * The three git calls run CONCURRENTLY, not in sequence. This is on a hotter path
 * than it looks: `/kortix/health` calls it on EVERY request (to compute
 * `repo_ready`), and both the frontend and the API poll health throughout boot —
 * so three serial process spawns per poll land squarely in the window where the
 * guest is CPU-saturated by the clone's index-pack, on a 2-vCPU box. All three
 * are read-only plumbing commands that take no index lock, so concurrency here is
 * safe; only the `.git` existence check has to happen first.
 */
export async function readRepoInfo(target: string): Promise<RepoInfo | null> {
  if (!(await pathExists(`${target}/.git`))) return null
  const [branch, commit, remote] = await Promise.all([
    execGit(['-C', target, 'rev-parse', '--abbrev-ref', 'HEAD']),
    execGit(['-C', target, 'rev-parse', 'HEAD']),
    execGit(['-C', target, 'remote', 'get-url', 'origin']),
  ])
  return {
    path: target,
    branch: branch.code === 0 ? branch.stdout.trim() : null,
    commit: commit.code === 0 ? commit.stdout.trim() : null,
    remoteUrl: remote.code === 0 ? remote.stdout.trim() : null,
  }
}

type CommitPushResult = {
  /** A new commit was created from dirty working-tree changes. */
  committed: boolean
  /** New commits were pushed to origin (false when the remote was already up to date). */
  pushed: boolean
  /** Nothing changed: clean tree and the branch was already pushed. */
  nothingToDo: boolean
  branch: string | null
  headSha: string | null
}

/**
 * Materialize the repository INTO PLACE for the host-driven commit-push. Since
 * #12136 a session boots with an empty /workspace, so the target can hold the
 * agent's files with no `.git` at commit-push time. The boot path's own
 * materialization lives in src/harness/shared/workspace-setup.ts (cloneRepo)
 * and lib→harness is a banned import boundary (check-architecture.mjs); it
 * also expects an EMPTY target, so this runs `git init` in place, points
 * origin at the managed remote, fetches the base tip, and checks the session
 * branch out from it — an ordinary checkout keeps untracked files, so nothing
 * the session wrote is deleted. Private to this module: the boot path needs
 * the full clone flow (retries, baked-checkout adoption), this needs only
 * what a push requires.
 */
async function materializeRepoForCommitPush(cfg: Config, repoUrl: string, target: string): Promise<void> {
  const base = cfg.defaultBranch
  await mkdir(target, { recursive: true })
  const init = await execGit(['-C', target, 'init'])
  if (init.code !== 0) throw new Error(`git init failed: ${init.stderr || init.stdout}`)

  // Idempotent across a half-finished earlier materialize: origin may exist.
  const existingRemote = await execGit(['-C', target, 'remote', 'get-url', 'origin'])
  const remote = existingRemote.code === 0
    ? await execGit(['-C', target, 'remote', 'set-url', 'origin', repoUrl])
    : await execGit(['-C', target, 'remote', 'add', 'origin', repoUrl])
  if (remote.code !== 0) throw new Error(`git remote origin setup failed: ${remote.stderr || remote.stdout}`)

  const credential = await resolveCloneCredential(cfg)
  // Always fetch the base refspec: the workspace diff (vcsDiff) reads
  // refs/remotes/origin/<base>, so a materialized repo must carry it. A
  // resumed session may also have pushed the session branch already: fetch it
  // too when it differs from the base, so the checkout starts at ITS tip (a
  // checkout from the base tip would orphan those commits and the push would
  // be rejected). A fresh session's branch has no remote ref — that is the
  // ordinary state, so the miss falls through to the base tip (same tolerance
  // as refreshRepo). Any other fetch failure is fatal.
  const branch = cfg.branchName || base
  const fetchArgs = (ref: string) => [
    '-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=12',
    '-C', target, 'fetch', '--depth', '1', '--no-tags', 'origin',
    `+refs/heads/${ref}:refs/remotes/origin/${ref}`,
  ]
  const baseFetched = await gitWithAuth(credential, repoUrl, fetchArgs(base), { timeoutMs: 30_000 })
  if (baseFetched.code !== 0) throw new Error(`git fetch failed: ${baseFetched.stderr || baseFetched.stdout}`)
  let startPoint = `refs/remotes/origin/${base}`
  if (branch !== base) {
    const sessionFetched = await gitWithAuth(credential, repoUrl, fetchArgs(branch), { timeoutMs: 30_000 })
    const missingSessionBranch =
      sessionFetched.code !== 0 && /couldn't find remote ref|remote ref .* not found/i.test(sessionFetched.stderr)
    if (sessionFetched.code !== 0 && !missingSessionBranch) {
      throw new Error(`git fetch failed: ${sessionFetched.stderr || sessionFetched.stdout}`)
    }
    if (!missingSessionBranch) startPoint = `refs/remotes/origin/${branch}`
  }
  // Untracked files that collide with a checkout path fail the checkout and
  // surface the git error — never overwritten, never forced.
  const checkout = await execGit(['-C', target, 'checkout', '-B', branch, startPoint])
  if (checkout.code !== 0) throw new Error(`git checkout failed: ${checkout.stderr || checkout.stdout}`)

  await configureRepoGitIdentity(cfg, target)
  logger.info('[git] materialized repo for commit-push', { target, base, branch, start: startPoint })
}

/**
 * Commit the workspace's pending changes and push the session branch to
 * origin — the host-driven equivalent of what an agent does before opening a
 * change request, so the dashboard could open one without routing through the
 * LLM.
 *
 * NOTE (2026-05-29): currently UNUSED — the shipped flow lets the agent do this
 * from a chat prompt. Kept as the host-driven primitive for a possible
 * fully-UI change-request flow (see routes/git.ts). Idempotent:
 *   - dirty tree            → stage all, commit (with `message`), push
 *   - committed-but-unpushed → push only
 *   - clean + up to date     → no-op (`nothingToDo: true`)
 *
 * Auth + identity reuse the same machinery as clone/refresh: the per-boot
 * clone token for push credentials and the configured git identity for the
 * commit author/committer.
 */
export async function commitAndPushWorkingTree(
  cfg: Config,
  opts: { message?: string } = {},
): Promise<CommitPushResult> {
  const target = cfg.projectTarget
  let before = await readRepoInfo(target)
  // A FAILED earlier materialize (a fetch failure, a checkout collision, a
  // kill mid-run) leaves .git with an UNBORN head: readRepoInfo answers
  // non-null with branch/commit null. Committing onto that would create a
  // root commit holding only the agent files — a CR merged from it deletes
  // every base file. Treat it as unmaterialized and re-materialize: every
  // step of the fallback is idempotent. Without a configured remote there is
  // nothing to materialize from, and the refusal below stands.
  if (cfg.repoUrl && (!before || (!before.commit && !before.branch))) {
    await materializeRepoForCommitPush(cfg, cfg.repoUrl, target)
    before = await readRepoInfo(target)
  }
  if (!before) throw new Error('project repo is not materialized')

  const branch = cfg.branchName || before.branch
  if (!branch) throw new Error('no branch checked out to push')

  // 1. Stage + commit anything in the working tree.
  const status = await execGit(['-C', target, 'status', '--porcelain'])
  if (status.code !== 0) {
    throw new Error(`git status failed: ${status.stderr || status.stdout}`)
  }
  let committed = false
  if (status.stdout.trim().length > 0) {
    const added = await execGit(['-C', target, 'add', '-A'])
    if (added.code !== 0) throw new Error(`git add failed: ${added.stderr || added.stdout}`)

    const message = (opts.message?.trim() || 'Update from session').slice(0, 500)
    const commit = await execGit(['-C', target, 'commit', '-m', message], {
      env: buildGitIdentityEnv(cfg),
    })
    if (commit.code === 0) {
      committed = true
    } else if (!/nothing to commit|no changes added/i.test(`${commit.stdout} ${commit.stderr}`)) {
      throw new Error(`git commit failed: ${commit.stderr || commit.stdout}`)
    }
  }

  // 2. Push HEAD to the session branch on origin.
  const cloneCredential = await resolveCloneCredential(cfg)
  const authRepoUrl = cfg.repoUrl ?? before.remoteUrl ?? undefined
  const push = await gitWithAuth(cloneCredential, authRepoUrl, [
    '-C',
    target,
    'push',
    'origin',
    `HEAD:refs/heads/${branch}`,
  ])
  if (push.code !== 0) {
    throw new Error(`git push failed: ${push.stderr || push.stdout}`)
  }
  const remoteUpToDate = /Everything up-to-date/i.test(`${push.stdout} ${push.stderr}`)

  const after = await readRepoInfo(target)
  return {
    committed,
    pushed: !remoteUpToDate,
    nothingToDo: !committed && remoteUpToDate,
    branch,
    headSha: after?.commit ?? before.commit,
  }
}

export async function refreshRepo(
  cfg: Config,
): Promise<{ before: RepoInfo | null; after: RepoInfo | null }> {
  const target = cfg.projectTarget
  const before = await readRepoInfo(target)
  // A fresh session boots with no checkout at all (/workspace is empty since
  // #12136): there is nothing to fetch or pull, so the whole refresh is a
  // no-op. Throwing here made `POST /kortix/refresh` answer 409 for exactly
  // those sessions, and the Reload-config action silently did nothing.
  if (!before) return { before: null, after: null }

  const cloneCredential = await resolveCloneCredential(cfg)
  if (cfg.repoUrl) {
    const setUrl = await gitWithAuth(cloneCredential, cfg.repoUrl, [
      '-C',
      target,
      'remote',
      'set-url',
      'origin',
      cfg.repoUrl,
    ])
    if (setUrl.code !== 0) throw new Error(`git remote set-url failed: ${setUrl.stderr}`)
  }

  const authRepoUrl = cfg.repoUrl ?? before.remoteUrl ?? undefined
  const branch = cfg.branchName || before.branch || cfg.defaultBranch
  const fetched = await gitWithAuth(cloneCredential, authRepoUrl, [
    '-C',
    target,
    'fetch',
    '--prune',
    'origin',
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
  ])
  // A session branch that was never pushed has NO remote ref, and that is the
  // ordinary state of a session which has not proposed its changes yet — the
  // branch is created locally at boot and only reaches origin when the user
  // proposes. Treating it as a failure made `POST /kortix/refresh` answer 500
  // for exactly those sessions, which is the common case: reload is offered by
  // the stale-config notice, and a brand-new session is the one most likely to
  // be told its config moved.
  //
  // Verified live on dev against a freshly provisioned session:
  //   git fetch refresh failed: fatal: couldn't find remote ref refs/heads/<session-id>
  //
  // There is nothing upstream to fast-forward from, so skip the pull. Any other
  // fetch failure is still fatal.
  const missingRemoteBranch =
    fetched.code !== 0 && /couldn't find remote ref/i.test(fetched.stderr)
  if (fetched.code !== 0 && !missingRemoteBranch) {
    throw new Error(`git fetch refresh failed: ${fetched.stderr}`)
  }

  if (missingRemoteBranch) {
    logger.info('[git] session branch is not on the remote yet; nothing to pull', { branch })
  } else {
    const pulled = await gitWithAuth(cloneCredential, authRepoUrl, [
      '-C',
      target,
      'pull',
      '--ff-only',
      'origin',
      branch,
    ])
    if (pulled.code !== 0) throw new Error(`git pull refresh failed: ${pulled.stderr}`)
  }

  const after = await readRepoInfo(target)
  if (!after) throw new Error('project repo disappeared after refresh')

  return { before, after }
}
