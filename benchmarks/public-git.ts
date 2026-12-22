// Manual benchmarks only. Fetch pinned public commits into an isolated bare repository;
// never check out, import or execute the fetched code.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const hex = /^[0-9a-f]{40}$/
const slug = /^[\w.-]+\/[\w.-]+$/

export interface PublicFetch {
  /** `owner/name` of a public GitHub repository. */
  repo: string
  /** Full commit ids to fetch. The first is the head. */
  commits: ReadonlyArray<string>
  /** History depth below each fetched commit, enough to reach the merge base. */
  depth: number
}

/**
 * Run `fn` in a bare repository holding only the pinned public commits. It is temporary unless
 * ROOK_BENCHMARK_CACHE names a private directory. Then a finished fetch is kept there and reused,
 * so repeated runs skip the network. The commits are pinned, so a kept copy cannot go stale.
 */
export async function withPublicCommits<A>(
  spec: PublicFetch,
  fn: (cwd: string) => Promise<A>,
): Promise<A> {
  if (!slug.test(spec.repo) || !spec.commits.length || !spec.commits.every((c) => hex.test(c))) {
    throw new Error('Invalid public fetch')
  }
  const cache = process.env.ROOK_BENCHMARK_CACHE
  const kept = cache
    ? join(cache, createHash('sha256').update(JSON.stringify(spec)).digest('hex').slice(0, 24))
    : undefined
  if (kept && existsSync(kept)) {
    return fn(kept)
  }
  if (cache) {
    await mkdir(cache, { recursive: true, mode: 0o700 })
  }
  const cwd = await mkdtemp(join(cache ?? tmpdir(), 'public-commit-'))
  // Fetch is deliberately unauthenticated. No shared objects, config, credential helpers or hooks.
  const git = (...args: Array<string>) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'http.followRedirects=false',
        '-c',
        'fetch.fsckObjects=true',
        ...args,
      ],
      {
        cwd,
        timeout: 300_000,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH,
          HOME: cwd,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_TERMINAL_PROMPT: '0',
          GIT_ALLOW_PROTOCOL: 'https',
        },
      },
    )
  try {
    git('init', '--bare', '--template=', '-q')
    git(
      'fetch',
      '--no-tags',
      '--no-recurse-submodules',
      `--depth=${Math.max(1, Math.round(spec.depth))}`,
      `https://github.com/${spec.repo}.git`,
      ...spec.commits,
    )
    if (kept) {
      // Another process may have finished the same fetch first. Either copy is complete.
      await rename(cwd, kept).catch((error: unknown) => {
        if (!existsSync(kept)) {
          throw error
        }
      })
      return await fn(kept)
    }
    return await fn(cwd)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

/** Whether an error came from the Git fetch rather than the review. */
export const isFetchError = (error: unknown) =>
  error instanceof Error && error.message.startsWith('Command failed: git')
