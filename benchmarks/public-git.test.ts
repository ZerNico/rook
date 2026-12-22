import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { withPublicCommits } from './public-git'

const spec = { repo: 'example/none', commits: ['a'.repeat(40)], depth: 1 }

afterEach(() => vi.unstubAllEnvs())

it('reuses a kept fetch without the network and leaves it in place', async () => {
  const cache = await mkdtemp(join(tmpdir(), 'rook-cache-test-'))
  try {
    const key = createHash('sha256').update(JSON.stringify(spec)).digest('hex').slice(0, 24)
    await mkdir(join(cache, key))
    vi.stubEnv('ROOK_BENCHMARK_CACHE', cache)
    // Without Git on the path, any fetch would fail.
    vi.stubEnv('PATH', '')
    expect(await withPublicCommits(spec, async (cwd) => cwd)).toBe(join(cache, key))
    await expect(withPublicCommits({ ...spec, depth: 2 }, async () => 'ran')).rejects.toThrow()
    // A failed fetch is never kept.
    expect(await readdir(cache)).toEqual([key])
  } finally {
    await rm(cache, { recursive: true, force: true })
  }
})
