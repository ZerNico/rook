/* eslint-disable quality/no-unsafe-dictionary-type -- synthetic GitHub JSON payloads */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { HttpError } from '../src/errors'
import { MAX_REVIEW_CONFIG_BYTES } from '../src/review-config'
import { BASE, CONFIG, FAKE_TOKEN, FakeGitHub, REPO, pullPayload, rejection, setup } from './fake'

const TREE = 'c'.repeat(40)
const COMMIT_ROUTE = 'GET /repos/{owner}/{repo}/git/commits/{commit_sha}'
const TREE_ROUTE = 'GET /repos/{owner}/{repo}/git/trees/{tree_sha}'
const BLOB_ROUTE = 'GET /repos/{owner}/{repo}/git/blobs/{file_sha}'

function blobSha(bytes: Buffer): string {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}

function wrap(bytes: Buffer): string {
  return (bytes.toString('base64').match(/.{1,60}/g) ?? []).join('\n') + '\n'
}

interface Entry {
  path: string
  mode?: string
  type?: string
  sha?: string
  /** Unknown on purpose: tests feed malformed sizes. */
  size?: unknown
}

/** A synthetic repository: one commit, one root tree and a handful of blobs, all by object id. */
class GitFake extends FakeGitHub {
  commitSha = BASE
  tree: Array<Entry> = []
  truncated: unknown = false
  blobs = new Map<string, Record<string, unknown>>()
  commitOverride: Record<string, unknown> | undefined
  treeOverride: Record<string, unknown> | undefined
  treeError: HttpError | undefined

  /** Add a regular root file and its blob, returning the bytes' object id. */
  file(path: string, content: string | Buffer, extra: Partial<Entry> = {}): string {
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
    const sha = blobSha(bytes)
    this.tree.push({ path, mode: '100644', type: 'blob', sha, size: bytes.length, ...extra })
    this.blobs.set(sha, {
      sha,
      size: bytes.length,
      encoding: 'base64',
      content: wrap(bytes),
    })
    return sha
  }

  override async request(
    ...args: Parameters<FakeGitHub['request']>
  ): ReturnType<FakeGitHub['request']> {
    const [, route, params] = args
    if (route === COMMIT_ROUTE) {
      this.calls.push({ scope: args[0], route, params, headers: args[3] })
      if (params.commit_sha !== this.commitSha) {
        throw new HttpError(404, 'Not Found')
      }
      return {
        status: 200,
        headers: {},
        data: this.commitOverride ?? { sha: this.commitSha, tree: { sha: TREE } },
      }
    }
    if (route === TREE_ROUTE) {
      this.calls.push({ scope: args[0], route, params, headers: args[3] })
      if (this.treeError) {
        throw this.treeError
      }
      if (params.tree_sha !== TREE) {
        throw new HttpError(404, 'Not Found')
      }
      return {
        status: 200,
        headers: {},
        data: this.treeOverride ?? { sha: TREE, tree: this.tree, truncated: this.truncated },
      }
    }
    if (route === BLOB_ROUTE) {
      this.calls.push({ scope: args[0], route, params, headers: args[3] })
      const blob = this.blobs.get(String(params.file_sha))
      if (!blob) {
        throw new HttpError(404, 'Not Found')
      }
      return { status: 200, headers: {}, data: blob }
    }
    return super.request(...args)
  }
}

const YAML = 'reviews:\n  auto_review:\n    base_branches:\n      - release/.*\n'

describe('reviewConfig', () => {
  it('reads .coderabbit.yaml at the pinned commit with a non-recursive tree and one blob', async () => {
    const fake = new GitFake()
    fake.file('README.md', 'hello')
    fake.file('.coderabbit.yaml', YAML)
    const { api } = setup(fake)
    await expect(api.reviewConfig?.(CONFIG, REPO, BASE)).resolves.toBe(YAML)
    expect(fake.calls.map((c) => c.route)).toEqual([COMMIT_ROUTE, TREE_ROUTE, BLOB_ROUTE])
    const [commit, tree, blob] = fake.calls
    expect(commit.params).toMatchObject({ owner: 'acme', repo: 'widgets', commit_sha: BASE })
    expect(tree.params).toEqual({ owner: 'acme', repo: 'widgets', tree_sha: TREE })
    expect(blob.params).toMatchObject({ owner: 'acme', repo: 'widgets' })
    for (const call of fake.calls) {
      expect(call.scope).toEqual({ kind: 'installation', installationId: 77 })
      expect(call.params).not.toHaveProperty('recursive')
      expect(call.headers['if-none-match']).toBeUndefined()
    }
    // No clone or token: only the guarded API client was used.
    expect(fake.tokens.minted).toEqual([])
  })

  it('falls back to .coderabbit.yml only when .yaml is absent', async () => {
    const fake = new GitFake()
    fake.file('.coderabbit.yml', 'a: 1\n')
    await expect(setup(fake).api.reviewConfig?.(CONFIG, REPO, BASE)).resolves.toBe('a: 1\n')
    const both = new GitFake()
    both.file('.coderabbit.yml', 'a: 1\n')
    both.file('.coderabbit.yaml', 'b: 2\n')
    await expect(setup(both).api.reviewConfig?.(CONFIG, REPO, BASE)).resolves.toBe('b: 2\n')
  })

  it('returns undefined only for a complete listing without either file', async () => {
    const fake = new GitFake()
    fake.file('README.md', 'x')
    fake.file('.CodeRabbit.yaml', 'wrong case')
    fake.tree.push(
      { path: 'sub', mode: '040000', type: 'tree', sha: 'd'.repeat(40) },
      { path: '.coderabbit.yaml.bak', mode: '100644', type: 'blob', sha: 'e'.repeat(40), size: 1 },
    )
    const { api } = setup(fake)
    await expect(api.reviewConfig?.(CONFIG, REPO, BASE)).resolves.toBeUndefined()
    expect(fake.count(BLOB_ROUTE)).toBe(0)
  })

  it('decodes multi-byte UTF-8 and an empty file', async () => {
    const fake = new GitFake()
    fake.file('.coderabbit.yaml', 'tone: "héllo ✓"\n')
    await expect(setup(fake).api.reviewConfig?.(CONFIG, REPO, BASE)).resolves.toBe(
      'tone: "héllo ✓"\n',
    )
    const empty = new GitFake()
    empty.file('.coderabbit.yaml', '')
    await expect(setup(empty).api.reviewConfig?.(CONFIG, REPO, BASE)).resolves.toBe('')
  })

  it.each([
    ['a symlink', { mode: '120000' }],
    ['a submodule', { mode: '160000', type: 'commit' }],
    ['a directory', { mode: '040000', type: 'tree' }],
  ])('refuses %s, even when a lower-priority file exists', async (_name, extra) => {
    const fake = new GitFake()
    fake.file('.coderabbit.yaml', YAML, extra)
    fake.file('.coderabbit.yml', 'a: 1\n')
    const { api } = setup(fake)
    const error = await rejection(api.reviewConfig?.(CONFIG, REPO, BASE) ?? Promise.resolve())
    expect(error.code).toBe('invalid_response')
    expect(fake.count(BLOB_ROUTE)).toBe(0)
  })

  it('refuses a truncated or malformed listing instead of reading absence', async () => {
    for (const truncated of [true, undefined, 'false']) {
      const fake = new GitFake()
      fake.truncated = truncated
      await expect(setup(fake).api.reviewConfig?.(CONFIG, REPO, BASE)).rejects.toMatchObject({
        code: 'invalid_response',
      })
    }
    const wrongTree = new GitFake()
    wrongTree.treeOverride = { sha: 'f'.repeat(40), tree: [], truncated: false }
    await expect(setup(wrongTree).api.reviewConfig?.(CONFIG, REPO, BASE)).rejects.toMatchObject({
      code: 'invalid_response',
    })
    const notArray = new GitFake()
    notArray.treeOverride = { sha: TREE, tree: 'nope', truncated: false }
    await expect(setup(notArray).api.reviewConfig?.(CONFIG, REPO, BASE)).rejects.toMatchObject({
      code: 'invalid_response',
    })
  })

  it('refuses a commit response for another object or without a tree id', async () => {
    const other = new GitFake()
    other.commitOverride = { sha: 'f'.repeat(40), tree: { sha: TREE } }
    await expect(setup(other).api.reviewConfig?.(CONFIG, REPO, BASE)).rejects.toMatchObject({
      code: 'invalid_response',
    })
    const bad = new GitFake()
    bad.commitOverride = { sha: BASE, tree: { sha: '../../evil' } }
    await expect(setup(bad).api.reviewConfig?.(CONFIG, REPO, BASE)).rejects.toMatchObject({
      code: 'invalid_response',
    })
    expect(bad.count(TREE_ROUTE)).toBe(0)
  })

  it('refuses a duplicate entry', async () => {
    const fake = new GitFake()
    fake.file('.coderabbit.yaml', YAML)
    fake.file('.coderabbit.yaml', 'other: 1\n')
    await expect(setup(fake).api.reviewConfig?.(CONFIG, REPO, BASE)).rejects.toMatchObject({
      code: 'invalid_response',
    })
  })

  it('enforces the size limit before requesting the blob', async () => {
    const atLimit = new GitFake()
    atLimit.file('.coderabbit.yaml', 'a'.repeat(MAX_REVIEW_CONFIG_BYTES))
    await expect(setup(atLimit).api.reviewConfig?.(CONFIG, REPO, BASE)).resolves.toHaveLength(
      MAX_REVIEW_CONFIG_BYTES,
    )
    const over = new GitFake()
    over.file('.coderabbit.yaml', 'a'.repeat(MAX_REVIEW_CONFIG_BYTES + 1))
    await expect(setup(over).api.reviewConfig?.(CONFIG, REPO, BASE)).rejects.toThrow(/too large/)
    expect(over.count(BLOB_ROUTE)).toBe(0)
    for (const size of [-1, 1.5, '10', null]) {
      const odd = new GitFake()
      odd.file('.coderabbit.yaml', YAML, { size })
      await expect(setup(odd).api.reviewConfig?.(CONFIG, REPO, BASE)).rejects.toMatchObject({
        code: 'invalid_response',
      })
      expect(odd.count(BLOB_ROUTE)).toBe(0)
    }
  })

  it('refuses blobs that disagree with the tree or are not strictly decodable', async () => {
    const secret = 'token: very-private-value'
    const bad: Array<[string, (blob: Record<string, unknown>) => void]> = [
      ['encoding', (b) => (b.encoding = 'utf8')],
      ['size', (b) => (b.size = 1)],
      ['object id', (b) => (b.sha = 'f'.repeat(40))],
      ['alphabet', (b) => (b.content = '!!!!')],
      ['padding', (b) => (b.content = 'YQ')],
      ['content type', (b) => (b.content = 12)],
      ['huge content', (b) => (b.content = 'A'.repeat(MAX_REVIEW_CONFIG_BYTES * 2 + 1))],
      // Same length and valid base64, but not the bytes the object id names.
      ['swapped bytes', (b) => (b.content = wrap(Buffer.from(secret.replace('t', 'T'))))],
    ]
    for (const [name, mutate] of bad) {
      const fake = new GitFake()
      const sha = fake.file('.coderabbit.yaml', secret)
      const blob = fake.blobs.get(sha)
      if (!blob) {
        throw new Error('missing synthetic blob')
      }
      mutate(blob)
      const error = await rejection(
        setup(fake).api.reviewConfig?.(CONFIG, REPO, BASE) ?? Promise.resolve(),
      )
      expect(error.code, name).toBe('invalid_response')
      expect(error.message, name).not.toContain('very-private-value')
    }
  })

  it('refuses invalid UTF-8 and NUL bytes without echoing them', async () => {
    for (const bytes of [Buffer.from([0x61, 0xff, 0xfe, 0x0a]), Buffer.from('a: 1\0\n')]) {
      const fake = new GitFake()
      fake.file('.coderabbit.yaml', bytes)
      const error = await rejection(
        setup(fake).api.reviewConfig?.(CONFIG, REPO, BASE) ?? Promise.resolve(),
      )
      expect(error.code).toBe('invalid_response')
      expect(error.message).not.toContain('a: 1')
    }
  })

  it('does not turn API failures into absence', async () => {
    const missing = new GitFake()
    missing.commitSha = 'd'.repeat(40)
    await expect(setup(missing).api.reviewConfig?.(CONFIG, REPO, BASE)).rejects.toMatchObject({
      code: 'http',
      status: 404,
    })
    const gone = new GitFake()
    gone.file('.coderabbit.yaml', YAML)
    gone.blobs.clear()
    await expect(setup(gone).api.reviewConfig?.(CONFIG, REPO, BASE)).rejects.toMatchObject({
      code: 'http',
      status: 404,
    })
    const down = new GitFake()
    down.treeError = new HttpError(403, 'Resource not accessible')
    await expect(setup(down).api.reviewConfig?.(CONFIG, REPO, BASE)).rejects.toMatchObject({
      status: 403,
    })
  })

  it('validates input before any request and never sends credentials in params', async () => {
    const fake = new GitFake()
    fake.file('.coderabbit.yaml', YAML)
    const { api } = setup(fake)
    for (const sha of [
      'main',
      'HEAD',
      BASE.toUpperCase(),
      BASE.slice(1),
      `${BASE}\n`,
      '../' + BASE,
    ]) {
      await expect(api.reviewConfig?.(CONFIG, REPO, sha)).rejects.toMatchObject({
        code: 'invalid_input',
      })
    }
    await expect(
      api.reviewConfig?.(CONFIG, { ...REPO, fullName: 'acme/../evil' }, BASE),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(
      api.reviewConfig?.({ appId: '1', privateKey: 'nope' }, REPO, BASE),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    expect(fake.calls).toHaveLength(0)
    await api.reviewConfig?.(CONFIG, REPO, BASE)
    expect(JSON.stringify(fake.calls)).not.toContain(FAKE_TOKEN)
  })

  it('reads the pull request target commit it is given, never the head', async () => {
    const fake = new GitFake()
    fake.file('.coderabbit.yaml', YAML)
    const { api } = setup(fake)
    const [pr] = await api.pulls(CONFIG, REPO)
    await api.reviewConfig?.(CONFIG, REPO, pr.baseSha)
    expect(fake.calls.find((c) => c.route === COMMIT_ROUTE)?.params.commit_sha).toBe(BASE)
    expect(fake.calls.some((c) => JSON.stringify(c.params).includes(pr.headSha))).toBe(false)
  })
})

function withRepo(repo: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return pullPayload({ ...extra, base: { ref: 'main', sha: BASE, repo: { id: 900, ...repo } } })
}

describe('pull request mapping for branch filtering', () => {
  it('maps the base repository default branch and a normalized creation time', async () => {
    const fake = new FakeGitHub()
    fake.pulls = [
      withRepo({ default_branch: 'trunk' }, { created_at: '2026-12-14T10:11:12Z' }),
      withRepo({ default_branch: 'develop' }, { number: 6, created_at: '2026-12-14T10:11:12.5Z' }),
    ]
    const { api } = setup(fake)
    const prs = await api.pulls(CONFIG, REPO)
    expect(prs[0]).toMatchObject({ defaultBranch: 'trunk', createdAt: '2026-12-14T10:11:12.000Z' })
    expect(prs[1]).toMatchObject({
      defaultBranch: 'develop',
      createdAt: '2026-12-14T10:11:12.500Z',
    })
    // The single-PR read goes through the same mapping.
    expect(await api.pullStatus(CONFIG, REPO, 5)).not.toHaveProperty('defaultBranch')
  })

  it('never invents a default branch or creation time', async () => {
    const fake = new FakeGitHub()
    const hostile = ['', '\n', 'a\u0000b', 'x'.repeat(256), 42, null, { name: 'main' }, ['main']]
    fake.pulls = [
      pullPayload({ number: 1 }),
      ...hostile.map((value, index) =>
        withRepo({ default_branch: value }, { number: 10 + index, created_at: value }),
      ),
      ...[
        'yesterday',
        '1',
        '2026-12-14',
        '2026-12-14T10:11:12',
        '2026-13-45T99:99:99Z',
        'Dec 14 2026',
      ].map((created_at, index) => withRepo({}, { number: 30 + index, created_at })),
    ]
    const prs = await setup(fake).api.pulls(CONFIG, REPO)
    expect(prs).toHaveLength(1 + hostile.length + 6)
    for (const pr of prs) {
      expect(pr).not.toHaveProperty('defaultBranch')
      expect(pr).not.toHaveProperty('createdAt')
    }
  })

  it('takes the default branch from the base repository, not the head or the base ref', async () => {
    const fake = new FakeGitHub()
    fake.pulls = [
      pullPayload({
        base: { ref: 'release', sha: BASE, repo: { id: 900, default_branch: 'trunk' } },
        head: { ref: 'f', sha: 'a'.repeat(40), repo: { id: 900, default_branch: 'evil' } },
      }),
    ]
    const [pr] = await setup(fake).api.pulls(CONFIG, REPO)
    expect(pr).toMatchObject({ base: 'release', defaultBranch: 'trunk' })
  })
})
