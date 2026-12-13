// Synthetic Git histories for tests and evals. Repositories are created in a fresh temp directory
// with isolated Git configuration; nothing outside that directory is touched.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const env = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Rook Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Rook Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
}

export const git = (cwd: string, ...args: Array<string>) =>
  execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()

/** File contents keyed by path. `null` deletes, `{ symlink }` creates a symbolic link. */
export type Files = Record<string, string | null | { symlink: string } | Buffer>

export interface FixtureRepo {
  dir: string
  /** Commit ids by label. */
  commits: Record<string, string>
  cleanup: () => void
}

const apply = (dir: string, files: Files) => {
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path)
    rmSync(full, { force: true, recursive: true })
    if (content === null) {
      continue
    }
    mkdirSync(dirname(full), { recursive: true })
    if (typeof content === 'object' && !Buffer.isBuffer(content)) {
      symlinkSync(content.symlink, full)
    } else {
      writeFileSync(full, content)
    }
  }
}

/**
 * Build a repository: `main` gets `base`, then branch `feature` gets each of `changes` as a commit.
 * Optional `mainAfter` advances main after the branch point (a moving base).
 */
export const makeRepo = (spec: {
  base: Files
  changes: Array<Files>
  mainAfter?: Files
}): FixtureRepo => {
  const dir = mkdtempSync(join(tmpdir(), 'rook-fixture-'))
  git(dir, 'init', '-q', '-b', 'main')
  apply(dir, spec.base)
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  const commits: Record<string, string> = { base: git(dir, 'rev-parse', 'HEAD') }
  git(dir, 'checkout', '-q', '-b', 'feature')
  spec.changes.forEach((files, i) => {
    apply(dir, files)
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', `change ${i + 1}`)
  })
  commits.head = git(dir, 'rev-parse', 'HEAD')
  if (spec.mainAfter) {
    git(dir, 'checkout', '-q', 'main')
    apply(dir, spec.mainAfter)
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'main moves on')
    commits.mainTip = git(dir, 'rev-parse', 'HEAD')
    git(dir, 'checkout', '-q', 'feature')
  }
  return { dir, commits, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** A bare clone of a fixture, as the GitHub snapshot step would provide. */
export const bareClone = (repo: FixtureRepo) => {
  const dir = mkdtempSync(join(tmpdir(), 'rook-bare-'))
  git(dir, 'clone', '-q', '--bare', '--no-local', repo.dir, join(dir, 'repo.git'))
  return {
    dir: join(dir, 'repo.git'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}
