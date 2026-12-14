import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PullRequest, Repository } from '@rook/core'
import type { Context } from './context'
import { GitHubError, StaleError, errorMessage } from './errors'
import { checkPullRequest, checkRepository, int, rec } from './validate'
import type { AppConfig } from './validate'

const MIN_GIT = [2, 31] as const // GIT_CONFIG_COUNT/KEY/VALUE
const PASSTHROUGH_ENV = [
  'PATH',
  'HTTPS_PROXY',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
  'ALL_PROXY',
  'all_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'CURL_CA_BUNDLE',
  'SystemRoot',
]

function configEnv(entries: Array<[string, string]>): Record<string, string> {
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(entries.length) }
  entries.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key
    env[`GIT_CONFIG_VALUE_${i}`] = value
  })
  return env
}

/**
 * The only environment git ever sees: an allowlist from the server process (PATH, proxies, CA
 * bundles), an empty HOME, no system or global config, no prompts, https only, no hooks.
 */
export function isolatedGitEnv(
  root: string,
  protocol: 'https' | 'file',
  extraConfig: Array<[string, string]> = [],
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of PASSTHROUGH_ENV) {
    const value = process.env[name]
    if (value !== undefined) {
      env[name] = value
    }
  }
  const home = join(root, 'home')
  Object.assign(env, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: protocol,
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_ATTR_NOSYSTEM: '1',
    LC_ALL: 'C',
  })
  const base: Array<[string, string]> = [
    ['core.hooksPath', join(root, 'no-hooks')],
    ['core.fsmonitor', 'false'],
    ['credential.helper', ''],
    ['protocol.allow', 'never'],
    [`protocol.${protocol}.allow`, 'always'],
    ['protocol.version', '2'],
    ['http.followRedirects', 'false'],
    ['fetch.fsckObjects', 'true'],
    ['transfer.fsckObjects', 'true'],
    ['fetch.recurseSubmodules', 'false'],
    ['submodule.recurse', 'false'],
    ['gc.auto', '0'],
    ['maintenance.auto', 'false'],
  ]
  return { ...env, ...configEnv([...base, ...extraConfig]) }
}

async function ensureGit(
  ctx: Context,
  env: Record<string, string>,
  root: string,
  signal: AbortSignal,
): Promise<void> {
  const { stdout } = await ctx.deps.runGit({
    args: ['--version'],
    cwd: root,
    env,
    signal,
    timeoutMs: 10_000,
  })
  const match = /(\d+)\.(\d+)/.exec(stdout)
  if (!match) {
    throw new GitHubError('git', 'Could not determine the git version')
  }
  const [major, minor] = [Number(match[1]), Number(match[2])]
  if (major < MIN_GIT[0] || (major === MIN_GIT[0] && minor < MIN_GIT[1])) {
    throw new GitHubError('git', `git ${MIN_GIT.join('.')} or newer is required`)
  }
}

function scrub(message: string, secrets: Array<string>): string {
  let out = message
  for (const secret of secrets) {
    if (secret) {
      out = out.split(secret).join('[redacted]')
    }
  }
  return out
}

/**
 * Fetch the exact base and head commits of a pull request into a fresh, isolated bare
 * repository (no checkout), hand its path to `run` and always delete it afterwards.
 *
 * - Only validated values reach git: a numeric PR number and two full SHAs. Nothing from PR
 *   text becomes a URL, ref or option. The remote is always the base repository, never a fork.
 * - The installation token is limited to this repository with `contents: read`, lives only in the
 *   environment of the single fetch process (never in argv, config files or the remote URL) and
 *   is revoked before `run` starts. `run` receives a path and nothing else.
 * - git runs with no inherited environment, no hooks, no templates, no helpers, https only, and
 *   fsck on received objects. Repository code is never executed.
 */
export async function withSnapshot<T>(
  ctx: Context,
  config: AppConfig,
  repo: Repository,
  pr: PullRequest,
  signal: AbortSignal,
  run: (cwd: string) => Promise<T>,
): Promise<T> {
  const checked = checkRepository(repo)
  checkPullRequest(pr)
  if (typeof signal?.throwIfAborted !== 'function' || typeof run !== 'function') {
    throw new GitHubError('invalid_input', 'An AbortSignal and a run function are required')
  }
  signal.throwIfAborted()
  const { client, transport } = ctx.session(config)
  const { deps } = ctx

  // Reject a stale head before spending a token or any bandwidth.
  const live = rec(
    (
      await client.get(
        { kind: 'installation', installationId: checked.installationId },
        'GET /repos/{owner}/{repo}/pulls/{pull_number}',
        { owner: checked.owner, repo: checked.name, pull_number: pr.number },
        { signal },
      )
    ).data,
    'pull request',
  )
  const liveBase = rec(live.base, 'pull base')
  const liveHead = rec(live.head, 'pull head')
  if (int(rec(liveBase.repo, 'pull base repo').id, 'base repo id') !== checked.repositoryId) {
    throw new StaleError('Pull request no longer belongs to this repository')
  }
  if (live.number !== pr.number || liveHead.sha !== pr.headSha) {
    throw new StaleError(
      'The pull request has new commits since it was selected. Review the latest commit instead.',
    )
  }

  const root = await mkdtemp(join(deps.tmpRoot, 'rook-snapshot-'))
  const secrets: Array<string> = []
  try {
    const repoDir = join(root, 'repo.git')
    await mkdir(join(root, 'home', '.config'), { recursive: true })
    await mkdir(join(root, 'no-hooks'))
    await mkdir(join(root, 'empty-template'))
    await writeFile(join(root, 'gitconfig'), '')
    const env = isolatedGitEnv(root, deps.allowedProtocol)
    const timeoutMs = deps.gitTimeoutMs
    const git = (args: Array<string>, extra: Record<string, string> = {}) =>
      deps.runGit({ args, cwd: root, env: { ...env, ...extra }, signal, timeoutMs })

    await ensureGit(ctx, env, root, signal)
    await git(['init', '--bare', '--quiet', `--template=${join(root, 'empty-template')}`, repoDir])

    const url = deps.remoteUrl(checked.owner, checked.name)
    if (url.startsWith('-')) {
      throw new GitHubError('invalid_input', 'Invalid remote')
    }
    const token = await transport.installationToken(checked.installationId, checked.repositoryId)
    secrets.push(token, Buffer.from(`x-access-token:${token}`).toString('base64'))
    try {
      // The token only ever exists in this one child's environment.
      const origin = new URL(url)
      const auth: Array<[string, string]> =
        origin.protocol === 'https:'
          ? [[`http.${origin.origin}/.extraHeader`, `Authorization: Basic ${secrets[1]}`]]
          : []
      const authEnv = isolatedGitEnv(root, deps.allowedProtocol, auth)
      await deps.runGit({
        args: [
          '--git-dir',
          repoDir,
          'fetch',
          '--quiet',
          '--no-tags',
          '--no-recurse-submodules',
          '--no-write-fetch-head',
          '--force',
          url,
          `+refs/pull/${pr.number}/head:refs/rook/head`,
          `${pr.baseSha}:refs/rook/base`,
        ],
        cwd: root,
        env: authEnv,
        signal,
        timeoutMs,
      })
    } catch (error) {
      if (error instanceof GitHubError) {
        throw new GitHubError(error.code, scrub(error.message, secrets))
      }
      throw new GitHubError('git', scrub(errorMessage(error), secrets))
    } finally {
      // Best effort: the token is short-lived and repository-scoped anyway.
      await transport.revokeToken(token).catch(() => undefined)
    }

    const resolve = async (ref: string) =>
      (
        await git(['--git-dir', repoDir, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
      ).stdout.trim()
    if ((await resolve('refs/rook/head')) !== pr.headSha) {
      throw new StaleError('Fetched pull request head does not match the reviewed SHA')
    }
    if ((await resolve('refs/rook/base')) !== pr.baseSha) {
      throw new StaleError('Fetched base commit does not match the requested SHA')
    }
    signal.throwIfAborted()
    return await run(repoDir)
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined)
  }
}
