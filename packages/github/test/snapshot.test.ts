/* eslint-disable quality/no-unsafe-dictionary-type -- synthetic GitHub JSON payloads */
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { GitCall, GitRunner } from '../src/git'
import { GitHubError } from '../src/errors'
import {
  BASE,
  CONFIG,
  FAKE_TOKEN,
  FakeGitHub,
  HEAD,
  REPO,
  pr,
  pullPayload,
  setup,
  rejection,
} from './fake'

const TOKEN_B64 = Buffer.from(`x-access-token:${FAKE_TOKEN}`).toString('base64')

function listFiles(dir: string): Array<string> {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listFiles(join(dir, entry.name)) : [join(dir, entry.name)],
  )
}

function live(patch: Record<string, unknown> = {}) {
  const fake = new FakeGitHub()
  fake.pulls = [pullPayload(patch)]
  return fake
}

function ctl() {
  return new AbortController().signal
}

const oldGit: GitRunner = async (call) => ({
  stdout: call.args[0] === '--version' ? 'git version 2.25.1' : '',
})

describe('withSnapshot (mocked git)', () => {
  let tmp: string
  let calls: Array<GitCall>
  let poison: Record<string, string | undefined>

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'rook-test-'))
    calls = []
    // Hostile ambient environment: none of this may reach git.
    poison = {
      GIT_SSH_COMMAND: 'touch /tmp/pwned',
      GIT_ASKPASS: '/tmp/askpass',
      GIT_DIR: '/tmp/elsewhere',
      GIT_TEMPLATE_DIR: '/tmp/evil-template',
      GIT_CONFIG_PARAMETERS: "'core.hooksPath'='/tmp/evil'",
      GIT_EXEC_PATH: '/tmp/evil-exec',
      GITHUB_TOKEN: 'ghp_ambient_secret',
      GH_TOKEN: 'ghp_ambient_secret2',
      ROOK_SECRET: 'ambient-rook-secret',
    }
    for (const [key, value] of Object.entries(poison)) {
      poison[key] = process.env[key]
      process.env[key] = value === undefined ? 'x' : value
    }
  })

  afterEach(() => {
    for (const [key, value] of Object.entries(poison)) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
    rmSync(tmp, { recursive: true, force: true })
  })

  function mockGit(options: { head?: string; base?: string; failFetch?: Error } = {}): GitRunner {
    return async (call) => {
      calls.push(call)
      const args = call.args
      if (args[0] === '--version') {
        return { stdout: 'git version 2.54.0\n' }
      }
      if (args.includes('fetch') && options.failFetch) {
        throw options.failFetch
      }
      if (args.includes('rev-parse')) {
        const ref = args.at(-1)!
        return {
          stdout: `${ref.startsWith('refs/rook/head') ? (options.head ?? HEAD) : (options.base ?? BASE)}\n`,
        }
      }
      return { stdout: '' }
    }
  }

  it('fetches only the base repository PR ref and the base SHA, with the token only in that one process env', async () => {
    const fake = live()
    const { api } = setup(fake, { runGit: mockGit(), tmpRoot: tmp })
    let seenCwd = ''
    let revokedBeforeRun: Array<string> = []
    const out = await api.withSnapshot(CONFIG, REPO, pr(), ctl(), async (cwd) => {
      seenCwd = cwd
      revokedBeforeRun = [...fake.tokens.revoked]
      expect(existsSync(cwd) || cwd.endsWith('repo.git')).toBe(true)
      return 'result'
    })
    expect(out).toBe('result')

    expect(fake.tokens.minted).toEqual([{ installationId: 77, repositoryId: 900 }])
    expect(revokedBeforeRun).toEqual([FAKE_TOKEN])
    expect(seenCwd.startsWith(tmp)).toBe(true)

    const fetch = calls.find((c) => c.args.includes('fetch'))!
    expect(fetch.args).toContain('https://github.com/acme/widgets.git')
    expect(fetch.args).toContain('+refs/pull/5/head:refs/rook/head')
    expect(fetch.args).toContain(`${BASE}:refs/rook/base`)
    expect(fetch.args).toEqual(expect.arrayContaining(['--no-tags', '--no-recurse-submodules']))
    expect(fetch.args.filter((a) => a.startsWith('http') || a.includes('://'))).toHaveLength(1)

    // The credential exists in exactly one place: the fetch child's environment, not argv/files.
    const withToken = calls.filter(
      (c) => JSON.stringify(c).includes(TOKEN_B64) || JSON.stringify(c).includes(FAKE_TOKEN),
    )
    expect(withToken).toEqual([fetch])
    expect(fetch.args.join(' ')).not.toContain(FAKE_TOKEN)
    expect(fetch.args.join(' ')).not.toContain(TOKEN_B64)
    const headerKey = Object.entries(fetch.env).find(
      ([, v]) => v === `Authorization: Basic ${TOKEN_B64}`,
    )
    expect(headerKey).toBeDefined()
    const index = headerKey![0].replace('VALUE', 'KEY')
    expect(fetch.env[index]).toBe('http.https://github.com/.extraHeader') // scoped to github.com only
  })

  it('gives git a clean, locked-down environment regardless of the server process', async () => {
    const { api } = setup(live(), { runGit: mockGit(), tmpRoot: tmp })
    await api.withSnapshot(CONFIG, REPO, pr(), ctl(), async () => 0)
    expect(calls.length).toBeGreaterThan(3)
    for (const call of calls) {
      for (const key of [
        'GIT_SSH_COMMAND',
        'GIT_ASKPASS',
        'GIT_DIR',
        'GIT_TEMPLATE_DIR',
        'GIT_CONFIG_PARAMETERS',
        'GIT_EXEC_PATH',
        'GITHUB_TOKEN',
        'GH_TOKEN',
        'ROOK_SECRET',
      ]) {
        expect(call.env).not.toHaveProperty(key)
      }
      expect(
        Object.keys(call.env).filter(
          (k) => /TOKEN|SECRET|PASSWORD|KEY$/.test(k) && !k.startsWith('GIT_CONFIG_KEY_'),
        ),
      ).toEqual([])
      expect(call.env).toMatchObject({
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_ALLOW_PROTOCOL: 'https',
      })
      expect(call.env.HOME.startsWith(tmp)).toBe(true)
      expect(call.env.GIT_CONFIG_GLOBAL.startsWith(tmp)).toBe(true)
      const config = Object.fromEntries(
        Array.from({ length: Number(call.env.GIT_CONFIG_COUNT) }, (_, i) => [
          call.env[`GIT_CONFIG_KEY_${i}`],
          call.env[`GIT_CONFIG_VALUE_${i}`],
        ]),
      )
      expect(config['core.hooksPath']).toBeTruthy()
      expect(config['credential.helper']).toBe('')
      expect(config['protocol.allow']).toBe('never')
      expect(config['protocol.https.allow']).toBe('always')
      expect(config['http.followRedirects']).toBe('false')
      expect(config['fetch.fsckObjects']).toBe('true')
      expect(config['core.fsmonitor']).toBe('false')
    }
    // no checkout, no shell
    expect(
      calls.some((c) =>
        c.args.some((a) => ['checkout', 'clone', 'worktree', 'submodule', 'sh', '-c'].includes(a)),
      ),
    ).toBe(false)
    const init = calls.find((c) => c.args.includes('init'))!
    expect(init.args).toContain('--bare')
    expect(
      init.args.some((a) => a.startsWith('--template=') && a.length > '--template='.length),
    ).toBe(true)
  })

  it('removes everything afterwards, including when the callback throws', async () => {
    const { api } = setup(live(), { runGit: mockGit(), tmpRoot: tmp })
    await expect(
      api.withSnapshot(CONFIG, REPO, pr(), ctl(), async () => {
        throw new Error('review failed')
      }),
    ).rejects.toThrow('review failed')
    expect(readdirSync(tmp)).toEqual([])
    await api.withSnapshot(CONFIG, REPO, pr(), ctl(), async () => 1)
    expect(readdirSync(tmp)).toEqual([])
  })

  it('redacts the token from fetch failures, revokes it and never runs the callback', async () => {
    const fake = live()
    const failure = new GitHubError(
      'git',
      `git failed: unable to access with Authorization: Basic ${TOKEN_B64} and ${FAKE_TOKEN}`,
    )
    const { api } = setup(fake, { runGit: mockGit({ failFetch: failure }), tmpRoot: tmp })
    let ran = false
    const error = await rejection(
      api.withSnapshot(CONFIG, REPO, pr(), ctl(), async () => {
        ran = true
      }),
    )
    expect(ran).toBe(false)
    expect(error.message).not.toContain(FAKE_TOKEN)
    expect(error.message).not.toContain(TOKEN_B64)
    expect(error.message).toContain('[redacted]')
    expect(fake.tokens.revoked).toEqual([FAKE_TOKEN])
    expect(readdirSync(tmp)).toEqual([])
  })

  it('rejects a head that moved before spending a token or touching git', async () => {
    const fake = live({ head: { ref: 'f', sha: 'c'.repeat(40), repo: { id: 900 } } })
    const { api } = setup(fake, { runGit: mockGit(), tmpRoot: tmp })
    await expect(api.withSnapshot(CONFIG, REPO, pr(), ctl(), async () => 1)).rejects.toMatchObject({
      code: 'stale',
    })
    expect(fake.tokens.minted).toHaveLength(0)
    expect(calls).toHaveLength(0)
  })

  it('rejects a pull request that belongs to another repository', async () => {
    const fake = live({ base: { ref: 'main', sha: BASE, repo: { id: 31_337 } } })
    const { api } = setup(fake, { runGit: mockGit(), tmpRoot: tmp })
    await expect(api.withSnapshot(CONFIG, REPO, pr(), ctl(), async () => 1)).rejects.toMatchObject({
      code: 'stale',
    })
    expect(fake.tokens.minted).toHaveLength(0)
  })

  it('rejects when git returns a different commit than the one reviewed', async () => {
    const other = 'd'.repeat(40)
    for (const options of [{ head: other }, { base: other }]) {
      const { api } = setup(live(), { runGit: mockGit(options), tmpRoot: tmp })
      let ran = false
      await expect(
        api.withSnapshot(CONFIG, REPO, pr(), ctl(), async () => {
          ran = true
        }),
      ).rejects.toMatchObject({ code: 'stale' })
      expect(ran).toBe(false)
      expect(readdirSync(tmp)).toEqual([])
    }
  })

  it('refuses an old git that would ignore the isolation config', async () => {
    const { api } = setup(live(), { runGit: oldGit, tmpRoot: tmp })
    await expect(api.withSnapshot(CONFIG, REPO, pr(), ctl(), async () => 1)).rejects.toMatchObject({
      code: 'git',
    })
    expect(readdirSync(tmp)).toEqual([])
  })

  it('stops immediately when already aborted', async () => {
    const fake = live()
    const { api } = setup(fake, { runGit: mockGit(), tmpRoot: tmp })
    const controller = new AbortController()
    controller.abort()
    await expect(
      api.withSnapshot(CONFIG, REPO, pr(), controller.signal, async () => 1),
    ).rejects.toThrow()
    expect(fake.calls).toHaveLength(0)
    expect(calls).toHaveLength(0)
  })

  it('passes the abort signal to git and cleans up when aborted mid-fetch', async () => {
    const controller = new AbortController()
    const runGit: GitRunner = async (call) => {
      calls.push(call)
      if (call.args[0] === '--version') {
        return { stdout: 'git version 2.54.0' }
      }
      if (call.args.includes('fetch')) {
        expect(call.signal).toBe(controller.signal)
        controller.abort()
        throw new GitHubError('git', 'git failed: aborted')
      }
      return { stdout: '' }
    }
    const { api } = setup(live(), { runGit, tmpRoot: tmp })
    await expect(
      api.withSnapshot(CONFIG, REPO, pr(), controller.signal, async () => 1),
    ).rejects.toThrow()
    expect(readdirSync(tmp)).toEqual([])
  })

  it.each([
    ['uppercase head SHA', { headSha: 'A'.repeat(40) }],
    ['short head SHA', { headSha: 'abc123' }],
    ['option-like head SHA', { headSha: '--upload-pack=touch /tmp/pwned' }],
    ['ref-like base SHA', { baseSha: 'refs/heads/main' }],
    ['SHA with newline', { baseSha: `${'a'.repeat(39)}\n` }],
    ['zero PR number', { number: 0 }],
    ['negative PR number', { number: -1 }],
    ['fractional PR number', { number: 1.5 }],
    ['string PR number', { number: '5; rm -rf /' }],
    ['huge PR number', { number: 2 ** 60 }],
  ])('rejects %s before any request or process', async (_name, patch) => {
    const fake = live()
    const { api } = setup(fake, { runGit: mockGit(), tmpRoot: tmp })
    await expect(
      api.withSnapshot(CONFIG, REPO, Object.assign(pr(), patch), ctl(), async () => 1),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    expect(fake.calls).toHaveLength(0)
    expect(calls).toHaveLength(0)
  })

  it.each([
    ['option-like owner', { fullName: '-oProxyCommand=x/widgets' }],
    ['URL in the name', { fullName: 'https://evil.example/x' }],
    ['traversal', { fullName: 'acme/../../etc' }],
    ['extra segment', { fullName: 'acme/widgets/extra' }],
    ['whitespace', { fullName: 'acme/wid gets' }],
    ['non-numeric repository id', { id: '9; x' }],
    ['zero installation', { installationId: 0 }],
    ['fractional installation', { installationId: 1.5 }],
  ])('rejects %s in the repository record', async (_name, patch) => {
    const fake = live()
    const { api } = setup(fake, { runGit: mockGit(), tmpRoot: tmp })
    await expect(
      api.withSnapshot(CONFIG, { ...REPO, ...patch }, pr(), ctl(), async () => 1),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    expect(fake.calls).toHaveLength(0)
    expect(calls).toHaveLength(0)
  })

  it('never takes a fetch location from the pull request: title, branch names and URL are ignored', async () => {
    const fake = live()
    const { api } = setup(fake, { runGit: mockGit(), tmpRoot: tmp })
    const hostile = pr({
      title: 'https://evil.example/repo.git',
      head: '--upload-pack=x',
      base: 'refs/../../x',
      url: 'https://evil.example/pull/5',
    })
    await api.withSnapshot(CONFIG, REPO, hostile, ctl(), async () => 1)
    const fetch = calls.find((c) => c.args.includes('fetch'))!
    expect(fetch.args.join(' ')).not.toContain('evil')
    expect(fetch.args.join(' ')).not.toContain('--upload-pack')
  })
})

// A real git binary against a synthetic local origin. No network, no GitHub.
describe('withSnapshot (real git, synthetic origin)', () => {
  let work: string
  const hostileEnv: Record<string, string | undefined> = {}

  const cleanEnv = () => ({
    PATH: process.env.PATH!,
    HOME: work,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.invalid',
  })
  const git = (cwd: string, ...args: Array<string>) =>
    execFileSync('git', args, {
      cwd,
      env: cleanEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'rook-git-'))
  })
  afterEach(() => {
    for (const [key, value] of Object.entries(hostileEnv)) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
    rmSync(work, { recursive: true, force: true })
  })

  function origin() {
    const dir = join(work, 'origin')
    mkdirSync(dir)
    git(dir, 'init', '-q', '-b', 'main')
    writeFileSync(join(dir, 'a.txt'), 'one\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-qm', 'base')
    const base = git(dir, 'rev-parse', 'HEAD')
    git(dir, 'checkout', '-qb', 'feature')
    writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n')
    // A repository-controlled hook and attributes file must never run or matter.
    mkdirSync(join(dir, '.githooks'))
    writeFileSync(
      join(dir, '.githooks', 'post-checkout'),
      `#!/bin/sh\ntouch ${join(work, 'HOOK_RAN')}\n`,
      { mode: 0o755 },
    )
    writeFileSync(join(dir, '.gitattributes'), '* filter=pwn diff=pwn\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-qm', 'feature')
    const head = git(dir, 'rev-parse', 'HEAD')
    git(dir, 'update-ref', 'refs/pull/5/head', head)
    // main moves on after the PR was opened
    git(dir, 'checkout', '-q', 'main')
    writeFileSync(join(dir, 'b.txt'), 'later\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-qm', 'main moves')
    return { dir, base, head }
  }

  it('acquires exactly the base and head commits into a bare repo, without checkout, hooks or stored credentials', async () => {
    const { dir, base, head } = origin()
    for (const [key, value] of Object.entries({
      GIT_TEMPLATE_DIR: join(work, 'evil-template'),
      GIT_CONFIG_PARAMETERS: `'core.hooksPath'='${join(work, 'evil-hooks')}'`,
      GIT_EXTERNAL_DIFF: join(work, 'pwn'),
      GIT_SSH_COMMAND: `touch ${join(work, 'SSH_RAN')}`,
    })) {
      hostileEnv[key] = process.env[key]
      process.env[key] = value
    }
    mkdirSync(join(work, 'evil-template', 'hooks'), { recursive: true })
    writeFileSync(
      join(work, 'evil-template', 'hooks', 'post-checkout'),
      '#!/bin/sh\ntouch HOOK\n',
      { mode: 0o755 },
    )

    const fake = new FakeGitHub()
    fake.pulls = [
      pullPayload({
        head: { ref: 'feature', sha: head, repo: { id: 900 } },
        base: { ref: 'main', sha: base, repo: { id: 900 } },
      }),
    ]
    const roots: Array<string> = []
    const tmpRoot = join(work, 'tmp')
    mkdirSync(tmpRoot)
    const { api } = setup(fake, {
      tmpRoot,
      allowedProtocol: 'file',
      remoteUrl: () => `file://${dir}`,
    })

    const observed = await api.withSnapshot(
      CONFIG,
      REPO,
      pr({ headSha: head, baseSha: base }),
      new AbortController().signal,
      async (cwd) => {
        roots.push(cwd)
        // both exact commits are present as objects; nothing is checked out
        expect(git(cwd, '--git-dir', cwd, 'cat-file', '-t', head)).toBe('commit')
        expect(git(cwd, '--git-dir', cwd, 'cat-file', '-t', base)).toBe('commit')
        expect(git(cwd, '--git-dir', cwd, 'merge-base', base, head)).toBe(base)
        expect(git(cwd, '--git-dir', cwd, 'show', `${head}:a.txt`)).toBe('one\ntwo')
        expect(git(cwd, '--git-dir', cwd, 'rev-parse', '--is-bare-repository')).toBe('true')
        // the newer main commit was not fetched
        expect(() => git(cwd, '--git-dir', cwd, 'cat-file', '-e', 'refs/heads/main')).toThrow()
        const files = listFiles(join(cwd, '..'))
        expect(files.some((f) => /a\.txt$/.test(f))).toBe(false) // no working tree
        // credentials: not in the repo, not in any file, not in this process's environment
        for (const file of files) {
          if (statSync(file).size > 5_000_000) {
            continue
          }
          const text = readFileSync(file).toString('latin1')
          expect(text).not.toContain(FAKE_TOKEN)
          expect(text).not.toContain(TOKEN_B64)
        }
        expect(JSON.stringify(process.env)).not.toContain(FAKE_TOKEN)
        expect(readFileSync(join(cwd, 'config'), 'utf8')).not.toMatch(
          /extraheader|token|authorization|url/i,
        )
        // no hooks were installed, from the repo or from the poisoned template dir
        const hooks = join(cwd, 'hooks')
        expect(existsSync(hooks) ? readdirSync(hooks) : []).toEqual([])
        return 'ok'
      },
    )

    expect(observed).toBe('ok')
    expect(existsSync(join(work, 'HOOK_RAN'))).toBe(false)
    expect(existsSync(join(work, 'SSH_RAN'))).toBe(false)
    expect(existsSync(join(work, 'evil-template', 'hooks', 'HOOK'))).toBe(false)
    expect(existsSync(roots[0])).toBe(false) // cleaned up
    expect(readdirSync(tmpRoot)).toEqual([])
    expect(fake.tokens.revoked).toEqual([FAKE_TOKEN])
  })

  it('fails (and cleans up) when the origin has no such pull request ref', async () => {
    const { dir, base, head } = origin()
    const fake = new FakeGitHub()
    fake.pulls = [
      pullPayload({
        number: 6,
        head: { ref: 'feature', sha: head, repo: { id: 900 } },
        base: { ref: 'main', sha: base, repo: { id: 900 } },
      }),
    ]
    const tmpRoot = join(work, 'tmp')
    mkdirSync(tmpRoot)
    const { api } = setup(fake, {
      tmpRoot,
      allowedProtocol: 'file',
      remoteUrl: () => `file://${dir}`,
    })
    await expect(
      api.withSnapshot(
        CONFIG,
        REPO,
        pr({ number: 6, headSha: head, baseSha: base }),
        new AbortController().signal,
        async () => 1,
      ),
    ).rejects.toMatchObject({ code: 'git' })
    expect(readdirSync(tmpRoot)).toEqual([])
  })

  it('refuses a ref whose commit differs from the reviewed head', async () => {
    const { dir, base, head } = origin()
    // PR ref now points at a different commit than the one the API claimed
    git(dir, 'update-ref', 'refs/pull/5/head', base)
    const fake = new FakeGitHub()
    fake.pulls = [
      pullPayload({
        head: { ref: 'feature', sha: head, repo: { id: 900 } },
        base: { ref: 'main', sha: base, repo: { id: 900 } },
      }),
    ]
    const tmpRoot = join(work, 'tmp')
    mkdirSync(tmpRoot)
    const { api } = setup(fake, {
      tmpRoot,
      allowedProtocol: 'file',
      remoteUrl: () => `file://${dir}`,
    })
    let ran = false
    await expect(
      api.withSnapshot(
        CONFIG,
        REPO,
        pr({ headSha: head, baseSha: base }),
        new AbortController().signal,
        async () => {
          ran = true
        },
      ),
    ).rejects.toMatchObject({ code: 'stale' })
    expect(ran).toBe(false)
    expect(readdirSync(tmpRoot)).toEqual([])
  })
})
