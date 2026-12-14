import { createHash } from 'node:crypto'
import type { Repository } from '@rook/core'
import type { Context } from './context'
import { GitHubError } from './errors'
import type { Rec } from './validate'
import { assertSha, checkRepository, int, rec, recs, str } from './validate'
import type { AppConfig } from './validate'

/** Largest root configuration file Rook reads. Bigger files are refused, never truncated. */
export const MAX_REVIEW_CONFIG_BYTES = 65_536

/** Root file names in priority order. Exact, case-sensitive matches only. */
const CONFIG_NAMES = ['.coderabbit.yaml', '.coderabbit.yml'] as const
/** Regular files only: no symlink (120000), submodule (160000) or tree (040000). */
const REGULAR_MODES = new Set(['100644', '100755'])
const SHA = /^[0-9a-f]{40}$/
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

// Messages are fixed strings: neither file contents nor credentials may appear in an error.
function refuse(message: string): never {
  throw new GitHubError('invalid_response', message)
}

function sha(value: unknown, what: string): string {
  const text = str(value, what)
  if (!SHA.test(text)) {
    refuse(`Unexpected GitHub response: ${what}`)
  }
  return text
}

interface ConfigEntry {
  sha: string
  size: number
}

/** Pick the highest-priority root file from a non-recursive tree listing. */
function selectEntry(entries: Array<Rec>): ConfigEntry | undefined {
  for (const name of CONFIG_NAMES) {
    const matches = entries.filter((entry) => entry.path === name)
    if (matches.length === 0) {
      continue
    }
    // A present higher-priority file is never skipped in favor of a lower one.
    const [entry] = matches
    if (matches.length > 1 || entry.type !== 'blob' || !REGULAR_MODES.has(String(entry.mode))) {
      refuse('Review configuration is not a regular file')
    }
    const size = int(entry.size, 'review configuration size')
    if (size < 0 || size > MAX_REVIEW_CONFIG_BYTES) {
      refuse('Review configuration is too large')
    }
    return { sha: sha(entry.sha, 'review configuration object'), size }
  }
  return undefined
}

/** Strictly decode a blob response that must match the tree entry byte for byte. */
function decodeBlob(data: unknown, entry: ConfigEntry): string {
  const blob = rec(data, 'review configuration blob')
  if (blob.encoding !== 'base64' || blob.sha !== entry.sha || blob.size !== entry.size) {
    refuse('Unexpected GitHub response: review configuration blob')
  }
  const content = str(blob.content, 'review configuration content')
  // Bound the work before touching it: base64 grows by a third, plus line breaks.
  if (content.length > MAX_REVIEW_CONFIG_BYTES * 2) {
    refuse('Review configuration is too large')
  }
  const encoded = content.replaceAll('\n', '')
  if (encoded.length % 4 !== 0 || !BASE64.test(encoded)) {
    refuse('Review configuration is not valid base64')
  }
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length !== entry.size) {
    refuse('Review configuration size does not match')
  }
  // The object id is a hash of the bytes: this catches any substitution or corruption.
  const digest = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
  if (digest !== entry.sha) {
    refuse('Review configuration does not match its object id')
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return refuse('Review configuration is not valid UTF-8')
  }
  if (text.includes('\0')) {
    refuse('Review configuration is not text')
  }
  return text
}

/**
 * The root `.coderabbit.yaml` (else `.coderabbit.yml`) at one immutable commit of the target
 * repository, or `undefined` when neither exists. Reads a non-recursive tree and a single small
 * blob by object id through the installation-scoped client: no URLs from content, no ref names,
 * no clone, no following of symlinks or submodules. A truncated listing, an irregular or oversized
 * file, a malformed response or any API error is refused, never treated as absence.
 */
export async function reviewConfig(
  ctx: Context,
  config: AppConfig,
  repo: Repository,
  baseSha: string,
): Promise<string | undefined> {
  const checked = checkRepository(repo)
  assertSha(baseSha, 'Base SHA')
  const { client } = ctx.session(config)
  const scope = { kind: 'installation', installationId: checked.installationId } as const
  const target = { owner: checked.owner, repo: checked.name }

  // Resolve the commit by object id so a 40-hex string can never be read as a ref name.
  const commit = rec(
    (
      await client.get(scope, 'GET /repos/{owner}/{repo}/git/commits/{commit_sha}', {
        ...target,
        commit_sha: baseSha,
      })
    ).data,
    'commit',
  )
  if (commit.sha !== baseSha) {
    refuse('Unexpected GitHub response: commit')
  }
  const treeSha = sha(rec(commit.tree, 'commit tree').sha, 'commit tree')

  // No `recursive` parameter: only the root listing is requested.
  const tree = rec(
    (
      await client.get(scope, 'GET /repos/{owner}/{repo}/git/trees/{tree_sha}', {
        ...target,
        tree_sha: treeSha,
      })
    ).data,
    'tree',
  )
  if (tree.sha !== treeSha || tree.truncated !== false) {
    refuse('Review configuration could not be listed completely')
  }
  const entry = selectEntry(recs(tree.tree, 'tree entries'))
  if (!entry) {
    return undefined
  }

  const blob = await client.get(scope, 'GET /repos/{owner}/{repo}/git/blobs/{file_sha}', {
    ...target,
    file_sha: entry.sha,
  })
  return decodeBlob(blob.data, entry)
}
