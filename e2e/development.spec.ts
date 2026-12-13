import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, test } from '@playwright/test'

// Port zero lets the kernel allocate a free port, including alongside a user's dev session.
test('development serves SPA, HMR and protected API on one listener', async ({ page }) => {
  test.setTimeout(60_000)
  const data = await mkdtemp(join(tmpdir(), 'rook-dev-'))
  const fixture = await mkdtemp(join(process.cwd(), 'apps/web/hmr-probe-'))
  const child = spawn(
    join(process.cwd(), 'node_modules/.bin/vpx'),
    [
      '--watch',
      '--no-clear-screen',
      '--exclude',
      'apps/web/**',
      './apps/server/src/main.ts',
      'dev',
    ],
    {
      env: { PATH: process.env.PATH, HOME: data, ROOK_DATA_DIR: data, ROOK_PORT: '0' },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  )
  const stopped = once(child, 'exit')
  const log = createInterface({ input: child.stdout })
  try {
    let origin = ''
    for await (const line of log) {
      const address = /Rook listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(line)
      if (address) {
        origin = address[1]
        break
      }
    }
    expect(origin).not.toBe('')
    const sockets: Array<string> = []
    page.on('websocket', (socket) => sockets.push(new URL(socket.url()).host))
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    )
    await page.goto(`${origin}/reviews`)
    await expect(page.getByRole('heading', { name: 'Set up Rook' })).toBeVisible({
      timeout: 25_000,
    })
    expect((await page.request.get(`${origin}/api/status`)).status()).toBe(200)
    expect((await page.request.get(`${origin}/api/snapshot`)).status()).toBe(401)
    expect((await page.request.get(`${origin}/api/nope`)).status()).toBe(404)
    expect((await page.request.get(`${origin}/@fs/${data}/rook.secret`)).status()).toBe(403)
    expect(
      (await page.request.get(`${origin}/@fs/${process.cwd()}/apps/server/src/main.ts`)).status(),
    ).toBe(403)
    // Import a disposable CSS module, not a tracked source file. Vite must replace it
    // without replacing the document or losing the application server.
    const path = join(fixture, 'probe.css')
    await writeFile(path, ':root{--rook-hmr:before}')
    await page.evaluate(
      async (url) => {
        await import(url)
      },
      `/${basename(fixture)}/probe.css`,
    )
    const value = () =>
      page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--rook-hmr').trim(),
      )
    await expect.poll(value).toBe('before')
    const initial = await page.evaluate(() => performance.timeOrigin)
    await writeFile(path, ':root{--rook-hmr:after}')
    await expect.poll(value).toBe('after')
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(initial)
    expect(sockets).toContain(new URL(origin).host)
    expect(sockets.every((host) => host === new URL(origin).host)).toBe(true)
    expect(child.exitCode).toBeNull()
    await page.close()
  } finally {
    log.close()
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
    }
    await stopped
    await Promise.all([fixture, data].map((path) => rm(path, { recursive: true, force: true })))
  }
})
