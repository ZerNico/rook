// Read-only access to immutable Git objects. Every command is a fixed argument array run without a
// shell, with isolated configuration, no external diff/textconv drivers, no pager and capped output.
// Nothing here touches a working tree, so bare repositories work the same as normal ones.
import { spawn } from 'node:child_process'
import { Effect } from 'effect'

export class GitError extends Error {
  override readonly name = 'GitError'
}

export interface GitOutput {
  stdout: Buffer
  truncated: boolean
}

const ENV_KEEP = ['PATH', 'SYSTEMROOT', 'TMPDIR', 'TEMP', 'TMP', 'LANG']

const gitEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ENV_KEEP) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key]
    }
  }
  return {
    ...env,
    // No system/global config, attributes, prompts, replace refs, optional locks or lazy fetches.
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_LITERAL_PATHSPECS: '1',
    GIT_PAGER: 'cat',
    LC_ALL: 'C',
  }
}

const SAFE_CONFIG = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'diff.external=',
  '-c',
  'core.quotePath=false',
  '-c',
  'protocol.allow=never',
]

/** The single place a Git process is started: safe configuration, isolated environment, no shell. */
const spawnGit = (cwd: string, args: ReadonlyArray<string>, signal: AbortSignal) =>
  spawn('git', [...SAFE_CONFIG, ...args], {
    cwd,
    env: gitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    signal,
    windowsHide: true,
  })

/**
 * Run git and hand stdout to `onChunk` as it arrives, without buffering it. Returning true from
 * `onChunk` stops early: the process is killed and the effect succeeds with `stopped: true`.
 * Throwing fails the effect. Interrupting the effect kills the process.
 */
export const gitStream = (
  cwd: string,
  args: ReadonlyArray<string>,
  onChunk: (chunk: Buffer) => boolean,
  options: { okCodes?: ReadonlyArray<number> } = {},
): Effect.Effect<{ stopped: boolean }, GitError> =>
  Effect.callback<{ stopped: boolean }, GitError>((resume, signal) => {
    const okCodes = options.okCodes ?? [0]
    const child = spawnGit(cwd, args, signal)
    let stderr = ''
    let done = false
    const finish = (effect: Effect.Effect<{ stopped: boolean }, GitError>) => {
      if (done) {
        return
      }
      done = true
      resume(effect)
    }
    const stop = (effect: Effect.Effect<{ stopped: boolean }, GitError>) => {
      finish(effect)
      child.stdout.destroy()
      child.kill('SIGTERM')
    }
    child.stdout.on('error', () => {})
    child.stdout.on('data', (chunk: Buffer) => {
      if (done) {
        return
      }
      try {
        if (onChunk(chunk)) {
          stop(Effect.succeed({ stopped: true }))
        }
      } catch (error) {
        stop(
          Effect.fail(
            error instanceof GitError
              ? error
              : new GitError(`git ${args[0]} output could not be processed`),
          ),
        )
      }
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 2000) {
        stderr += chunk.toString('utf8')
      }
    })
    child.on('error', (error) => {
      if (signal.aborted) {
        return
      }
      finish(Effect.fail(new GitError(`git ${args[0]} failed to start: ${error.message}`)))
    })
    child.on('close', (code) => {
      if (signal.aborted) {
        return
      }
      if (okCodes.includes(code ?? -1)) {
        finish(Effect.succeed({ stopped: false }))
      } else {
        const detail = stderr.trim().split('\n').slice(0, 3).join(' ').slice(0, 300)
        finish(Effect.fail(new GitError(`git ${args[0]} exited with ${code}: ${detail}`)))
      }
    })
  })

/** Run git with a fixed argument array. Output beyond `maxBytes` is cut off and flagged. */
export const git = (
  cwd: string,
  args: ReadonlyArray<string>,
  options: { maxBytes?: number; okCodes?: ReadonlyArray<number> } = {},
): Effect.Effect<GitOutput, GitError> =>
  Effect.callback<GitOutput, GitError>((resume, signal) => {
    const maxBytes = options.maxBytes ?? 8 * 1024 * 1024
    const okCodes = options.okCodes ?? [0]
    const child = spawnGit(cwd, args, signal)
    const chunks: Array<Buffer> = []
    let size = 0
    let truncated = false
    let stderr = ''
    let done = false
    const finish = (effect: Effect.Effect<GitOutput, GitError>) => {
      if (done) {
        return
      }
      done = true
      resume(effect)
    }
    child.stdout.on('data', (chunk: Buffer) => {
      if (truncated) {
        return
      }
      if (size + chunk.length > maxBytes) {
        chunks.push(chunk.subarray(0, maxBytes - size))
        size = maxBytes
        truncated = true
        child.kill('SIGTERM')
        return
      }
      chunks.push(chunk)
      size += chunk.length
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 2000) {
        stderr += chunk.toString('utf8')
      }
    })
    child.on('error', (error) => {
      if (signal.aborted) {
        return
      }
      finish(Effect.fail(new GitError(`git ${args[0]} failed to start: ${error.message}`)))
    })
    child.on('close', (code) => {
      if (signal.aborted) {
        return
      }
      const stdout = Buffer.concat(chunks)
      if (truncated || okCodes.includes(code ?? -1)) {
        finish(Effect.succeed({ stdout, truncated }))
      } else {
        const detail = stderr.trim().split('\n').slice(0, 3).join(' ').slice(0, 300)
        finish(Effect.fail(new GitError(`git ${args[0]} exited with ${code}: ${detail}`)))
      }
    })
  })

const text = (out: GitOutput) => out.stdout.toString('utf8')

export const validRef = (ref: string) =>
  ref.length > 0 &&
  ref.length < 256 &&
  !ref.startsWith('-') &&
  // oxlint-disable-next-line no-control-regex -- rejecting control characters is the point
  !/[\u0000-\u001f\u007f\s]/.test(ref) &&
  !ref.includes('..') &&
  !ref.includes('@{')

/** Resolve a commit id or ref to a full commit id. Ranges, reflog syntax and options are rejected. */
export const resolveCommit = (cwd: string, ref: string) =>
  Effect.gen(function* () {
    if (!validRef(ref)) {
      return yield* Effect.fail(new GitError(`Invalid revision: ${JSON.stringify(ref)}`))
    }
    const out = yield* git(
      cwd,
      ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`],
      {
        maxBytes: 200,
      },
    ).pipe(Effect.mapError(() => new GitError(`Unknown revision: ${ref}`)))
    const sha = text(out).trim()
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) {
      return yield* Effect.fail(new GitError(`Unknown revision: ${ref}`))
    }
    return sha
  })

export const mergeBase = (cwd: string, a: string, b: string) =>
  git(cwd, ['merge-base', a, b], { maxBytes: 200 }).pipe(
    Effect.map((out) => text(out).trim().split('\n')[0] ?? ''),
    Effect.mapError(() => new GitError('The base and head revisions have no merge base')),
  )

/** Untrusted hints from the pinned PR range only. With -z a path cannot
 * contain the empty field separating commits. Disable rename detection so
 * both names must be eligible. Never use partial output for the scope test. */
export const commitMessages = (
  cwd: string,
  base: string,
  head: string,
  allowed: ReadonlySet<string>,
) =>
  git(
    cwd,
    [
      'log',
      '--no-merges',
      '--no-notes',
      '--no-show-signature',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--name-only',
      '-z',
      '--format=%x00msg:%B',
      '-8',
      `${base}..${head}`,
      '--',
    ],
    { maxBytes: 64 * 1024 },
  ).pipe(
    Effect.map((out) => {
      const messages: Array<string> = []
      if (out.truncated || !out.stdout.length) {
        return messages
      }
      const raw = text(out)
      if (!raw.startsWith('\0msg:') || !raw.endsWith('\0') || raw.includes('�')) {
        return messages
      }
      for (const record of raw.slice(1, -1).split('\0\0')) {
        const boundary = record.indexOf('\0\n')
        if (!record.startsWith('msg:') || boundary < 4) {
          continue
        }
        if (
          record
            .slice(boundary + 2)
            .split('\0')
            .every((path) => allowed.has(path))
        ) {
          messages.push(record.slice(4, boundary))
        }
      }
      return messages
    }),
    Effect.catch(() => Effect.succeed([] as Array<string>)),
  )

export interface TreeEntry {
  mode: string
  type: string
  oid: string
  size: number | null
  path: string
}

/** Every entry of a commit's tree (recursive), with blob sizes. */
export const listTree = (cwd: string, commit: string) =>
  git(cwd, ['ls-tree', '-r', '-z', '-l', '--full-tree', commit], {
    maxBytes: 64 * 1024 * 1024,
  }).pipe(
    Effect.flatMap((out) =>
      out.truncated
        ? Effect.fail(new GitError('Repository tree listing is too large'))
        : Effect.succeed(
            text(out)
              .split('\0')
              .filter(Boolean)
              .map((record): TreeEntry => {
                const tab = record.indexOf('\t')
                const [mode = '', type = '', oid = '', size = '-'] = record
                  .slice(0, tab)
                  .trim()
                  .split(/\s+/)
                return {
                  mode,
                  type,
                  oid,
                  size: size === '-' ? null : Number(size),
                  path: record.slice(tab + 1),
                }
              }),
          ),
    ),
  )

export const readBlob = (cwd: string, oid: string, maxBytes: number) =>
  git(cwd, ['cat-file', 'blob', oid], { maxBytes })

export type ChangeStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'type-changed'
  | 'unknown'

export interface Change {
  status: ChangeStatus
  path: string
  oldPath?: string
  oldMode: string
  newMode: string
  similarity?: number
}

const statusOf = (code: string): ChangeStatus =>
  (
    {
      A: 'added',
      M: 'modified',
      D: 'deleted',
      R: 'renamed',
      C: 'copied',
      T: 'type-changed',
    } as Record<string, ChangeStatus>
  )[code[0] ?? ''] ?? 'unknown'

/** Changed paths between two commits, with rename detection. Parsed from NUL-separated raw output. */
export const changedFiles = (cwd: string, base: string, head: string) =>
  git(cwd, ['diff-tree', '-r', '-z', '-M', '--raw', '--no-ext-diff', '--no-textconv', base, head], {
    maxBytes: 16 * 1024 * 1024,
  }).pipe(
    Effect.flatMap((out) => {
      if (out.truncated) {
        return Effect.fail(new GitError('Changed file list is too large'))
      }
      const parts = text(out).split('\0')
      const changes: Array<Change> = []
      for (let i = 0; i < parts.length; i++) {
        const meta = parts[i]
        if (!meta?.startsWith(':')) {
          continue
        }
        const [oldMode = '', newMode = '', , , code = ''] = meta.slice(1).split(' ')
        const status = statusOf(code)
        if (status === 'renamed' || status === 'copied') {
          const oldPath = parts[++i] ?? ''
          const path = parts[++i] ?? ''
          changes.push({
            status,
            path,
            oldPath,
            oldMode,
            newMode,
            similarity: Number(code.slice(1)) || undefined,
          })
        } else {
          changes.push({ status, path: parts[++i] ?? '', oldMode, newMode })
        }
      }
      return Effect.succeed(changes)
    }),
  )

/** Arguments of the unified diff for exactly the given (already policy-approved) paths. */
export const patchArgs = (base: string, head: string, paths: ReadonlyArray<string>) => [
  'diff-tree',
  '-p',
  '-M',
  '-U3',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--full-index',
  base,
  head,
  '--',
  ...paths,
]

/** Unified diff for exactly the given (already policy-approved) paths. */
export const patchFor = (
  cwd: string,
  base: string,
  head: string,
  paths: ReadonlyArray<string>,
  maxBytes: number,
) => git(cwd, patchArgs(base, head, paths), { maxBytes })

export interface GrepHit {
  path: string
  line: number
  text: string
}

/** Git reports at most this many matches per file; callers must say when a file reached it. */
export const GREP_MAX_PER_FILE = 20

/** Literal, case-sensitive search in a commit's tracked text files. */
export const grepLiteral = (cwd: string, commit: string, literal: string, maxBytes: number) =>
  git(
    cwd,
    [
      'grep',
      '-F',
      '-n',
      '-I',
      '-z',
      '--no-color',
      '--full-name',
      `--max-count=${GREP_MAX_PER_FILE}`,
      '-e',
      literal,
      commit,
      '--',
    ],
    { maxBytes, okCodes: [0, 1] },
  ).pipe(
    Effect.map((out) => {
      const hits: Array<GrepHit> = []
      const prefix = `${commit}:`
      for (const line of text(out).split('\n')) {
        if (!line) {
          continue
        }
        const [where = '', lineNo = '', ...rest] = line.split('\0')
        if (!where.startsWith(prefix)) {
          continue
        }
        const n = Number(lineNo)
        if (!Number.isInteger(n)) {
          continue
        }
        hits.push({ path: where.slice(prefix.length), line: n, text: rest.join('\0') })
      }
      return { hits, truncated: out.truncated }
    }),
  )
