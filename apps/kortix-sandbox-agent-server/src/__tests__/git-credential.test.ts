import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'bun:test'

import { CONTROL_PROXY_PLACEHOLDER_TOKEN } from '@/lib/control-proxy/constants'
import type { Config } from '@/lib/config/config'
import {
  buildGitAuthArgs,
  configureGitCredentialHelper,
  configureGlobalGitIdentity,
  configureRepoCredentialHelper,
  resolveGitCredentialOutput,
} from '@/lib/git/git'

const execFileAsync = promisify(execFile)

function baseConfig(over: Partial<Config> = {}): Config {
  return {
    servicePort: 8000,
    staticPort: 3211,
    workspace: '/workspace',
    projectTarget: '/workspace',
    defaultBranch: 'main',
    projectId: 'proj-1',
    apiUrl: undefined,
    repoUrl: 'https://api.kortix.test/v1/git/proj-1.git',
    branchName: 'session-xyz',
    baseSha: undefined,
    sandboxToken: 'kortix_sb_secret',
    gitUserName: 'Kortix Agent',
    gitUserEmail: 'agent@kortix.ai',
    ...over,
  }
}

describe('git credential helper', () => {
  it('returns only KORTIX_TOKEN for the Kortix Git proxy', async () => {
    const out = await resolveGitCredentialOutput(baseConfig({ apiUrl: 'https://api.kortix.test/v1' }))
    expect(out).toBe('username=x-access-token\npassword=kortix_sb_secret\n')
  })

  it('refuses a direct network Git origin instead of fetching its credential', async () => {
    const out = await resolveGitCredentialOutput(baseConfig({ repoUrl: 'https://git.example.test/repo' }))
    expect(out).toBeNull()
  })

  it('returns null when token/project/api are not all present', async () => {
    expect(await resolveGitCredentialOutput(baseConfig({ apiUrl: undefined }))).toBeNull()
    expect(await resolveGitCredentialOutput(baseConfig({ projectId: undefined }))).toBeNull()
    expect(await resolveGitCredentialOutput(baseConfig({ sandboxToken: undefined }))).toBeNull()
  })

  it('answers a loopback control-proxy request with the placeholder, never the real session token', async () => {
    const out = await resolveGitCredentialOutput(
      baseConfig({ repoUrl: undefined, apiUrl: undefined, sandboxToken: undefined }),
      'http://127.0.0.1:4322/v1/git/proj-1.git',
      {
        KORTIX_API_URL: 'http://127.0.0.1:4322/v1',
        KORTIX_CONTROL_PROXY_TOKEN: CONTROL_PROXY_PLACEHOLDER_TOKEN,
      },
    )
    expect(out).toBe(`username=x-access-token\npassword=${CONTROL_PROXY_PLACEHOLDER_TOKEN}\n`)
  })

  it('does not hand the session token to a direct origin even when a request URL is supplied', async () => {
    const out = await resolveGitCredentialOutput(
      baseConfig({ repoUrl: 'https://git.example.test/repo' }),
      'https://git.example.test/repo',
      { KORTIX_API_URL: 'http://127.0.0.1:4322/v1' },
    )
    expect(out).toBeNull()
  })

  it('configures git with a host-scoped credential helper pointing at this binary', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kortix-cred-home-'))
    try {
      await configureGitCredentialHelper(baseConfig(), home)
      const env = { ...process.env, HOME: home }
      const { stdout: helper } = await execFileAsync(
        'git',
        ['config', '--global', '--get', 'credential.https://api.kortix.test.helper'],
        { env, encoding: 'utf8' },
      )
      expect(helper.trim()).toContain('git-credential')
      expect(helper.trim().startsWith('!')).toBe(true)
      const { stdout: user } = await execFileAsync(
        'git',
        ['config', '--global', '--get', 'credential.https://api.kortix.test.username'],
        { env, encoding: 'utf8' },
      )
      expect(user.trim()).toBe('x-access-token')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('is idempotent across reboots (no duplicate helper lines)', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kortix-cred-home-'))
    try {
      const cfg = baseConfig()
      await configureGitCredentialHelper(cfg, home)
      await configureGitCredentialHelper(cfg, home)
      const env = { ...process.env, HOME: home }
      const { stdout } = await execFileAsync(
        'git',
        ['config', '--global', '--get-all', 'credential.https://api.kortix.test.helper'],
        { env, encoding: 'utf8' },
      )
      expect(stdout.trim().split('\n').filter(Boolean)).toHaveLength(1)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('configures the helper repo-locally (HOME-independent) on the materialized repo', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kortix-cred-repo-'))
    try {
      await execFileAsync('git', ['init', '-q', dir], { encoding: 'utf8' })
      await configureRepoCredentialHelper(baseConfig(), dir)
      // Read with an UNRELATED HOME to prove the config lives in the repo, not
      // in any global ~/.gitconfig.
      const env = { ...process.env, HOME: '/nonexistent-home-for-test' }
      const { stdout } = await execFileAsync(
        'git',
        ['-C', dir, 'config', '--local', '--get', 'credential.https://api.kortix.test.helper'],
        { env, encoding: 'utf8' },
      )
      expect(stdout.trim()).toContain('git-credential')
      const { stdout: user } = await execFileAsync(
        'git',
        ['-C', dir, 'config', '--local', '--get', 'credential.https://api.kortix.test.username'],
        { env, encoding: 'utf8' },
      )
      expect(user.trim()).toBe('x-access-token')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('also configures the helper for the loopback control proxy host when requested', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kortix-cred-home-'))
    try {
      await configureGitCredentialHelper(baseConfig(), home, { extraHosts: ['http://127.0.0.1:4322'] })
      const env = { ...process.env, HOME: home }
      const { stdout: canonical } = await execFileAsync(
        'git',
        ['config', '--global', '--get', 'credential.https://api.kortix.test.helper'],
        { env, encoding: 'utf8' },
      )
      expect(canonical.trim()).toContain('git-credential')
      const { stdout: loopback } = await execFileAsync(
        'git',
        ['config', '--global', '--get', 'credential.http://127.0.0.1:4322.helper'],
        { env, encoding: 'utf8' },
      )
      expect(loopback.trim()).toContain('git-credential')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('skips configuration when the sandbox is not a managed project', async () => {
    // A proxy repo URL alone is not enough: without the project identity the
    // guard must write nothing (the URL would otherwise yield a host).
    const home = await mkdtemp(join(tmpdir(), 'kortix-cred-home-'))
    try {
      await configureGitCredentialHelper(baseConfig({ projectId: undefined }), home)
      const env = { ...process.env, HOME: home }
      const res = await execFileAsync(
        'git',
        ['config', '--global', '--get-regexp', '^credential\\.'],
        { env, encoding: 'utf8' },
      ).catch((err: { code?: number }) => ({ code: err.code }))
      // `git config --get` exits 1 when the key is absent.
      expect('code' in res ? res.code : 0).toBe(1)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('sends the git auth header only to the Kortix Git proxy host', () => {
    // A token sent to github.com or a direct origin would leak the sandbox
    // credential off-platform.
    const encoded = Buffer.from('x-access-token:secret-token').toString('base64')

    expect(buildGitAuthArgs(undefined, undefined)).toEqual([])
    expect(buildGitAuthArgs('https://git.example.test/repo-id', 'secret-token')).toEqual([])
    expect(buildGitAuthArgs('https://github.com/kortix/suna.git', 'secret-token')).toEqual([])
    expect(buildGitAuthArgs('https://api.kortix.test/v1/git/project-123.git', 'secret-token')).toEqual([
      '-c',
      `http.https://api.kortix.test/.extraheader=AUTHORIZATION: basic ${encoded}`,
      '-c',
      `http.extraheader=AUTHORIZATION: basic ${encoded}`,
    ])
  })

  it('configures the default git identity in the harness home', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kortix-git-home-'))
    try {
      await configureGlobalGitIdentity(baseConfig(), home)
      const env = { ...process.env, HOME: home }
      const name = await execFileAsync('git', ['config', '--global', 'user.name'], { env, encoding: 'utf8' })
      const email = await execFileAsync('git', ['config', '--global', 'user.email'], { env, encoding: 'utf8' })
      expect(name.stdout.trim()).toBe('Kortix Agent')
      expect(email.stdout.trim()).toBe('agent@kortix.ai')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})
