import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { Page, Route } from '@playwright/test'
import type {
  Learning,
  Provider,
  Repository,
  RepositoryDefaults,
  Status,
} from '../packages/core/src/index'
import { seedReviews, testPublication } from '../apps/web/src/test/reviews'

// Exercise the built SPA, actual server and SQLite together. Never inherit a developer's
// installation, credentials, proxy identity or GitHub connection in this process.
let directory: string
let baseUrl: string
let child: ChildProcess | undefined

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'rook-browser-'))
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const address = probe.address()
  if (!address || typeof address === 'string') {
    throw new Error('No loopback port available')
  }
  baseUrl = `http://127.0.0.1:${address.port}`
  const closed = once(probe, 'close')
  probe.close()
  await closed
  child = spawn(join(process.cwd(), 'node_modules/.bin/vpx'), ['./apps/server/src/main.ts'], {
    env: {
      PATH: process.env.PATH,
      HOME: directory,
      ROOK_DATA_DIR: directory,
      ROOK_REVIEW_MAX_FILES: '84',
      ROOK_PORT: String(address.port),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  let startup = ''
  child.stdout?.setEncoding('utf8').on('data', (text: string) => {
    startup += text
  })
  await expect
    .poll(
      async () => {
        if (child?.exitCode !== null) {
          throw new Error('Rook exited during startup')
        }
        try {
          return (await fetch(`${baseUrl}/api/status`)).status
        } catch {
          return 0
        }
      },
      { timeout: 15_000 },
    )
    .toBe(200)
  const token = (await readFile(join(directory, 'setup-token'), 'utf8')).trim()
  expect(startup.includes(token)).toBe(false)
  expect(startup.includes(`cat -- '${join(directory, 'setup-token')}'`)).toBe(true)
  child.stdout?.removeAllListeners('data')
  child.stdout?.resume()
})

test.afterAll(async () => {
  if (child?.exitCode === null && child.signalCode === null) {
    const stopped = once(child, 'exit')
    child.kill('SIGTERM')
    await stopped
  }
  if (directory) {
    await rm(directory, { recursive: true, force: true })
  }
})

test.beforeEach(async ({ page }) => {
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === baseUrl ? route.continue() : route.abort(),
  )
})

async function stubInbox(page: Page) {
  const reviews = seedReviews(Date.now()).map((item) => item.review)
  await page.route('**/api/status', (route) =>
    route.fulfill({ json: { auth: 'authenticated', username: 'operator', mode: 'local' } }),
  )
  await page.route('**/api/snapshot', (route) =>
    route.fulfill({ json: { reviews, cursor: 0, repositories: [], providers: [] } }),
  )
  await page.route('**/api/events**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': hello\n\n' }),
  )
  await page.route('**/api/reviews/**', (route) => {
    const path = new URL(route.request().url()).pathname.split('/')
    const review = reviews.find((r) => r.id === path[3])
    if (!review) {
      return route.fulfill({ status: 404 })
    }
    return route.fulfill({
      json: path.at(-1) === 'publication' ? testPublication(review) : review,
    })
  })
}

/** Learnings and thread answers for every repository, with saved edits kept in `items`. */
async function stubLearnings(page: Page, items: Array<Learning>) {
  await page.route('**/api/repositories/*/thread-replies', (route) =>
    route.fulfill({
      json: {
        items: [],
        totals: { replies: 4, requests: 9, inputTokens: 3200, outputTokens: 410 },
      },
    }),
  )
  await page.route('**/api/repositories/*/learnings**', async (route) => {
    const request = route.request()
    const id = new URL(request.url()).pathname.split('/')[5]
    if (request.method() === 'GET' && !id) {
      return route.fulfill({ json: { items } })
    }
    const index = items.findIndex((l) => l.id === id)
    if (index < 0) {
      return route.fulfill({ status: 404, json: { error: 'Learning not found' } })
    }
    if (request.method() === 'DELETE') {
      items.splice(index, 1)
      return route.fulfill({ json: { ok: true } })
    }
    const body: unknown = request.postDataJSON()
    const next = { ...items[index], ...(typeof body === 'object' ? body : null) } as Learning
    items[index] = next
    return route.fulfill({ json: next })
  })
}

export const sampleLearnings = (): Array<Learning> => [
  {
    id: 'l1',
    text: 'The cache lives for one request. Check whether it escapes the handler before flagging missing invalidation.',
    path: 'src/cache/request.ts',
    state: 'pending',
    author: 'alex',
    source: { number: 42, url: 'https://github.com/northwind/api/pull/42#discussion_r1001' },
    createdAt: '2026-12-18T09:00:00.000Z',
    updatedAt: '2026-12-18T09:00:00.000Z',
    reviews: 0,
  },
  {
    id: 'l2',
    text: 'The queue retries failed jobs. Check that running a job twice won’t send a second receipt.',
    path: 'src/jobs/**',
    state: 'active',
    author: 'sam',
    source: { number: 39, url: 'https://github.com/northwind/api/pull/39#discussion_r1002' },
    createdAt: '2026-12-12T09:00:00.000Z',
    updatedAt: '2026-12-12T09:00:00.000Z',
    reviews: 3,
  },
  {
    id: 'l3',
    text: 'Public routes use the same error format. Check that new endpoints return a code and a message.',
    path: null,
    state: 'active',
    author: 'alex',
    source: { number: 31, url: 'https://github.com/northwind/api/pull/31#discussion_r1003' },
    createdAt: '2026-12-06T09:00:00.000Z',
    updatedAt: '2026-12-06T09:00:00.000Z',
    reviews: 0,
  },
  {
    id: 'l4',
    text: 'The importer accepts dates without a time zone. Treat those dates as UTC.',
    path: 'src/import/**',
    state: 'disabled',
    author: 'sam',
    source: { number: 25, url: 'https://github.com/northwind/api/pull/25#discussion_r1004' },
    createdAt: '2026-11-30T09:00:00.000Z',
    updatedAt: '2026-11-30T09:00:00.000Z',
    reviews: 1,
  },
]

async function stubReviewSettings(page: Page) {
  await page.route('**/api/settings', (route) =>
    route.fulfill({
      json: Object.fromEntries(
        [
          'maxTokens',
          'maxFiles',
          'maxFindings',
          'maxToolCalls',
          'maxRequests',
          'wallSeconds',
          'investigators',
        ].map((key) => [
          key,
          {
            value: key === 'maxTokens' ? 600_000 : key === 'investigators' ? 1 : 10,
            source: 'default',
          },
        ]),
      ),
    }),
  )
}

test('repository onboarding fits a phone in both color schemes', async ({ page }) => {
  await page.route('**/api/status', (route) =>
    route.fulfill({
      json: {
        auth: 'authenticated',
        mode: 'local',
        username: 'operator',
        host: {
          provider: 'github',
          origin: 'https://github.com',
          account: '4242',
          slug: 'rook-synthetic-app',
          checksDenied: true,
          webhook: { url: 'https://rook.example.test/api/github/webhook' },
        },
      },
    }),
  )
  await page.route('**/api/snapshot', (route) =>
    route.fulfill({
      json: {
        cursor: 0,
        providers: [],
        reviews: [],
        repositories: [
          { id: '1', fullName: 'acme/widgets', installationId: 1, enabled: true, publish: true },
        ],
      },
    }),
  )
  await page.route('**/api/events**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': hello\n\n' }),
  )
  await page.route('**/api/repository-defaults', (route) =>
    route.fulfill({ json: { mode: 'manual', summary: 'description' } }),
  )
  await stubLearnings(page, [])
  await stubReviewSettings(page)
  await page.setViewportSize({ width: 320, height: 640 })
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await page.goto(`${baseUrl}/repositories`)
    await expect(page.getByRole('link', { name: 'Add repositories' })).toHaveAttribute(
      'href',
      'https://github.com/apps/rook-synthetic-app/installations/new',
    )
    await expect(page.getByText('GitHub blocked a status check.')).toBeVisible()
    await page.getByRole('link', { name: /acme\/widgets/ }).click()
    await expect(page.getByText('Permission needed')).toBeVisible()
    await expect(page.getByText('GitHub blocked a status check.')).toBeHidden()
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true)
    await page.getByRole('link', { name: 'Back to repositories' }).click()
    await expect(page.getByText(/Waiting for the first update from GitHub/)).toBeVisible()
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true)
    await page.goto(`${baseUrl}/settings?section=defaults`)
    await expect(page.getByRole('combobox', { name: 'Review mode' })).toBeVisible()
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true)
  }
})

test('providers stay quiet until tested and fit a phone in both color schemes', async ({
  page,
}) => {
  const providers: Array<Provider> = [
    {
      id: 'p1',
      name: 'Hosted',
      model: 'review-model',
      baseUrl: 'https://llm.example.invalid/v1',
      hasKey: true,
    },
    {
      id: 'p2',
      name: 'Local',
      model: 'local-model',
      baseUrl: 'http://localhost:11434/v1',
      hasKey: false,
    },
  ]
  await page.route('**/api/status', (route) =>
    route.fulfill({ json: { auth: 'authenticated', username: 'operator', mode: 'local' } }),
  )
  await page.route('**/api/snapshot', (route) =>
    route.fulfill({ json: { cursor: 0, reviews: [], repositories: [], providers } }),
  )
  await page.route('**/api/events**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': hello\n\n' }),
  )
  let tested = 0
  await page.route('**/api/providers/p2/test', (route) => {
    tested += 1
    return route.fulfill({
      json: [
        { name: 'Connected', ok: true },
        { name: 'Tool calls', ok: true },
      ],
    })
  })
  for (const width of [320, 390]) {
    for (const scheme of ['light', 'dark'] as const) {
      await page.setViewportSize({ width, height: 760 })
      await page.emulateMedia({ colorScheme: scheme })
      await page.goto(`${baseUrl}/providers`)
      const list = page.getByRole('list', { name: 'Providers' })
      await expect(list.getByText('Default for reviews')).toHaveCount(1)
      await expect(list).not.toContainText(/key|Test passed|Test failed|Connected/i)
      await expect(page.getByRole('button', { name: 'Test Local' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Edit Local' })).toBeVisible()
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true)
    }
  }
  // Keyboard: open the overflow menu and close it again without acting.
  await page.getByRole('button', { name: 'More actions for Local' }).focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('menuitem', { name: 'Make default' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menuitem')).toHaveCount(0)

  await page.getByRole('button', { name: 'Test Local' }).click()
  await page.getByRole('button', { name: 'Run test' }).click()
  await expect(page.getByText('Passed every check just now.')).toBeVisible()
  await page.getByRole('button', { name: 'Close', exact: true }).first().click()
  const local = page.getByRole('listitem').filter({ hasText: 'Local' })
  await expect(local).toContainText('Test passed just now')
  await expect(page.getByRole('listitem').filter({ hasText: 'Hosted' })).not.toContainText(
    /Test (passed|failed)/,
  )
  expect(tested).toBe(1)

  await page.getByRole('button', { name: 'Add provider' }).click()
  await page.getByRole('button', { name: 'Ollama' }).click()
  const editor = page.getByRole('dialog')
  await expect(editor.getByLabel('Endpoint', { exact: true })).toHaveValue(
    'http://localhost:11434/v1',
  )
  await expect(editor.getByLabel('Name', { exact: true })).toHaveValue('Ollama')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  )
})

/** One field of a stubbed JSON request body, if it is a string or a boolean. */
function sent(route: Route, key: string): string | boolean | undefined {
  const body: unknown = route.request().postDataJSON()
  if (typeof body !== 'object' || body === null) {
    return undefined
  }
  const value: unknown = Object.getOwnPropertyDescriptor(body, key)?.value
  return typeof value === 'string' || typeof value === 'boolean' ? value : undefined
}
const sentText = (route: Route, key: string) => {
  const value = sent(route, key)
  return typeof value === 'string' ? value : ''
}

/** A synthetic installation the wizard can walk through. Nothing leaves the browser. */
async function stubSetup(page: Page) {
  const world: {
    host?: Status['host']
    repositories: Array<Repository>
    providers: Array<Provider>
    defaults: RepositoryDefaults
    writes: Array<string>
  } = {
    repositories: [],
    providers: [],
    defaults: { mode: 'manual', summary: 'description' },
    writes: [],
  }
  await page.route('**/api/status', (route) =>
    route.fulfill({
      json: { auth: 'authenticated', mode: 'local', username: 'operator', host: world.host },
    }),
  )
  await page.route('**/api/snapshot', (route) =>
    route.fulfill({
      json: {
        cursor: 0,
        reviews: [],
        repositories: world.repositories,
        providers: world.providers,
      },
    }),
  )
  await page.route('**/api/events**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': hello\n\n' }),
  )
  await page.route('**/api/repository-defaults', async (route) => {
    if (route.request().method() === 'PUT') {
      world.writes.push('defaults')
      const mode = sent(route, 'mode')
      const summary = sent(route, 'summary')
      if (
        (mode === 'manual' || mode === 'private' || mode === 'publish') &&
        (summary === 'description' || summary === 'comment' || summary === 'disabled')
      ) {
        world.defaults = { mode, summary }
      }
    }
    await route.fulfill({ json: world.defaults })
  })
  await page.route('**/api/github/registration/complete', (route) => {
    world.writes.push('registration')
    world.host = {
      provider: 'github',
      origin: 'https://github.com',
      account: '4242',
      slug: 'rook-synthetic-app',
    }
    return route.fulfill({ json: { slug: 'rook-synthetic-app' } })
  })
  await page.route('**/api/host/sync', (route) => {
    world.writes.push('sync')
    world.repositories = [
      { id: '1', fullName: 'acme/widgets', installationId: 1, enabled: true, publish: true },
      {
        id: '2',
        fullName: 'acme/a-repository-with-a-rather-long-name',
        installationId: 1,
        enabled: true,
        publish: true,
      },
    ]
    return route.fulfill({ json: world.repositories })
  })
  await page.route('**/api/repositories/*', async (route) => {
    const id = new URL(route.request().url()).pathname.split('/')[3]
    const enabled = sent(route, 'enabled') === true
    const publish = sent(route, 'publish') === true
    world.writes.push(`repository ${id}`)
    world.repositories = world.repositories.map((r) =>
      r.id === id ? { ...r, enabled, publish } : r,
    )
    await route.fulfill({ json: world.repositories.find((r) => r.id === id) })
  })
  await page.route('**/api/providers', async (route) => {
    world.writes.push('provider')
    const saved: Provider = {
      id: 'p1',
      name: sentText(route, 'name'),
      baseUrl: sentText(route, 'baseUrl'),
      model: sentText(route, 'model'),
      hasKey: sentText(route, 'apiKey') !== '',
    }
    world.providers = [saved]
    await route.fulfill({ json: saved })
  })
  await page.route('**/api/providers/*/test', (route) => {
    world.writes.push('test')
    return route.fulfill({
      json: [
        { name: 'Connects', ok: true },
        { name: 'Calls tools', ok: true },
      ],
    })
  })
  return world
}

const fitsWidth = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)

/** Tab from the top of the page until `name` has focus, as a keyboard user would. */
async function tabTo(
  page: Page,
  role: 'button' | 'link' | 'combobox' | 'radio',
  name: string | RegExp,
) {
  const target = page.getByRole(role, typeof name === 'string' ? { name, exact: true } : { name })
  await page.locator('body').focus()
  for (let i = 0; i < 60; i += 1) {
    await page.keyboard.press('Tab')
    if (await target.evaluate((el) => el === document.activeElement)) {
      return
    }
  }
  throw new Error(`${role} ${name} is not reachable with Tab`)
}

for (const width of [1440, 390]) {
  test(`the setup wizard walks from GitHub to a model at ${width}px with the keyboard`, async ({
    page,
  }) => {
    const world = await stubSetup(page)
    await page.setViewportSize({ width, height: 900 })

    // An empty inbox points at the wizard instead of opening anything by itself.
    await page.goto(`${baseUrl}/reviews`)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await page.getByRole('link', { name: 'Set up Rook' }).click()
    await expect(page.getByRole('heading', { name: 'Connect GitHub' })).toBeVisible()
    await expect(page.getByText('Pull requests', { exact: true })).toBeVisible()
    await tabTo(page, 'radio', /^Post reviews/)
    await page.keyboard.press('ArrowRight')
    await expect(page.getByRole('radio', { name: /Read only/ })).toBeChecked()
    await expect(page.getByText('Checks', { exact: true })).toHaveCount(0)
    await tabTo(page, 'button', 'Create App on GitHub')
    await tabTo(page, 'button', 'Skip')
    expect(await fitsWidth(page)).toBe(true)
    expect(world.writes).toEqual([])

    // GitHub sends the browser back with a one-time code.
    await page.goto(`${baseUrl}/welcome?code=synthetic-code&state=synthetic-state`)
    await expect(page.getByRole('heading', { name: 'Choose repositories' })).toBeVisible()
    await expect(page).toHaveURL(/\/welcome\?step=repositories$/)
    await expect(page.getByText('acme/widgets')).toBeVisible()
    await tabTo(page, 'combobox', 'Reviews for acme/widgets')
    await page.keyboard.press('ArrowDown')
    await page.getByRole('option', { name: 'Manual only' }).click()
    await expect(page.getByRole('combobox', { name: 'Reviews for acme/widgets' })).toHaveText(
      /Manual only/,
    )
    expect(await fitsWidth(page)).toBe(true)
    await tabTo(page, 'button', 'Continue')
    await page.keyboard.press('Enter')

    await expect(page.getByRole('heading', { name: 'Add a model' })).toBeFocused()
    await tabTo(page, 'button', 'OpenAI')
    await page.keyboard.press('Enter')
    await expect(page.getByRole('textbox', { name: 'Endpoint' })).toHaveValue(
      'https://api.openai.com/v1',
    )
    await page.getByRole('textbox', { name: 'Model' }).fill('synthetic-model')
    await tabTo(page, 'button', 'Save and test')
    await page.keyboard.press('Enter')
    await expect(page.getByText('The endpoint passed every check.')).toBeVisible()
    expect(await fitsWidth(page)).toBe(true)
    await tabTo(page, 'button', 'Continue')
    await page.keyboard.press('Enter')

    await expect(page.getByRole('heading', { name: 'Rook is ready' })).toBeFocused()
    await expect(page.getByText('rook-synthetic-app, posting on')).toBeVisible()
    await expect(page.getByText('1 repository, new pull requests')).toBeVisible()
    await expect(page.getByText('synthetic-model on api.openai.com')).toBeVisible()
    await expect(page.getByText('Rook checks GitHub every 30 seconds')).toBeVisible()
    await tabTo(page, 'link', 'Review an open pull request')
    await tabTo(page, 'link', 'Go to inbox')
    expect(await fitsWidth(page)).toBe(true)
    expect(world.writes).toEqual(['registration', 'sync', 'repository 1', 'provider', 'test'])
  })
}

test('review tab strips have no independent vertical scroll range', async ({ page }) => {
  await stubInbox(page)
  await page.goto(`${baseUrl}/reviews/seed-incomplete`)
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 800 })
    for (const name of ['Review sections', 'Review details']) {
      const tabs = page.getByRole('tablist', { name })
      await expect(tabs).toBeVisible()
      const range = await tabs.evaluate((list) => {
        return [list, list.parentElement!].map((box) => {
          box.scrollTop = 100
          return {
            offset: box.scrollTop,
            scrollable: ['scroll', 'auto'].includes(getComputedStyle(box).overflowY),
          }
        })
      })
      for (const box of range) {
        expect(box, `${name} at ${width}px`).toEqual({ offset: 0, scrollable: false })
      }
    }
    await page.getByRole('tab', { name: 'Walkthrough' }).click()
    await page.getByRole('tab', { name: 'Diagnostics' }).click()
    await expect(page.getByRole('heading', { name: 'Usage by stage' })).toBeVisible()
    await page.getByRole('tab', { name: 'Summary', exact: true }).click()
  }
})

test('partial reviews explain the blocking stage without presenting unknown usage as zero', async ({
  page,
}) => {
  await stubInbox(page)
  await page.goto(`${baseUrl}/reviews/seed-incomplete`)
  await expect(page.getByRole('heading', { name: 'Incomplete review' })).toBeVisible()
  await expect(
    page.getByText(/Investigation: too few requests remained for the next step/).first(),
  ).toBeVisible()
  await page.getByRole('tab', { name: 'Diagnostics' }).click()
  await expect(page.getByRole('heading', { name: 'Usage by stage' })).toBeVisible()
  await expect(page.getByText(/unknown in .*unknown out/i).first()).toBeVisible()
  await page.getByRole('tab', { name: 'Summary', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Usage by stage' })).toHaveCount(0)
})

test('review inbox, detail navigation and shortcuts work with a real browser top layer', async ({
  page,
}) => {
  await stubInbox(page)
  await page.goto(`${baseUrl}/reviews`)
  const inbox = page.getByRole('list', { name: 'Reviews' })
  await expect(inbox).toBeVisible()
  // External SVG sprites can fail to load even when the host SVG has a size.
  await expect(page.getByRole('link', { name: 'Rook, reviews' }).locator('use')).toBeVisible()
  await page.keyboard.press('/')
  const search = page.getByRole('searchbox')
  await expect(search).toBeFocused()
  await search.fill('findAccount')
  await expect(inbox.getByRole('link')).toHaveCount(2)
  await inbox.getByRole('link').first().click()
  await expect(page.getByRole('heading', { name: '1 finding' })).toBeVisible()
  await expect(inbox).toBeVisible()
  const diffTab = page.getByRole('tab', { name: /Diff/ })
  const findingsTab = page.getByRole('tab', { name: /Findings/ })
  const marked = page.locator('[data-target]')
  await diffTab.click()
  await expect(page.locator('[data-line]').first()).toBeInViewport()
  await expect(marked).toHaveCount(0)
  await findingsTab.click()
  await page.getByRole('button', { name: 'View in diff' }).click()
  await expect(marked).toHaveAttribute('data-line', '24')
  await expect(marked).toHaveAttribute('data-path', 'src/accounts/store.ts')
  await page.reload()
  await expect(marked).toHaveAttribute('data-line', '24')
  await findingsTab.click()
  await diffTab.click()
  await expect(page.locator('[data-line]').first()).toBeInViewport()
  await expect(marked).toHaveCount(0)
  expect(new URL(page.url()).searchParams.has('line')).toBe(false)
  expect(new URL(page.url()).searchParams.has('file')).toBe(false)
  await expect(page.getByRole('tabpanel', { name: /Diff/ })).toHaveJSProperty('scrollTop', 0)
  await findingsTab.click()
  await page.getByRole('button', { name: 'Focus mode' }).click()
  await expect(inbox).toHaveCount(0)
  await page.keyboard.press('j')
  await expect(page.getByRole('heading', { name: 'No issues found' })).toBeVisible()
  await page.keyboard.press('k')
  await expect(page.getByRole('heading', { name: '1 finding' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(inbox).toBeVisible()
  await expect(search).toHaveValue('findAccount')
  // On a narrow screen there is no list pane to handle shortcuts. The same
  // controller still steps through the filtered list and can bring search back.
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(inbox).toHaveCount(0)
  await page.keyboard.press('j')
  await expect(page.getByRole('heading', { name: 'No issues found' })).toBeVisible()
  await page.keyboard.press('/')
  await expect(search).toBeFocused()
  await expect(search).toHaveValue('findAccount')
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.getByRole('combobox', { name: /Filter reviews/ }).click()
  await page.getByRole('option', { name: /Needs attention/ }).click()
  await expect(inbox.getByRole('link')).toHaveCount(1)
  await page.getByRole('link', { name: /Providers/ }).click()
  await expect(page.getByRole('heading', { name: 'Providers', exact: true })).toBeVisible()
  await expect(inbox).toHaveCount(0)
})

// Four recorded runs of one pull request: a two-pass series on one revision, then a posted run
// and a failed retry on a newer push. Everything else is a different pull request.
function historyRuns(now: number) {
  const [base, ...others] = seedReviews(now).map((item) => item.review)
  const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString()
  const at = (sha: string) => ({ ...base.pr, headSha: sha.repeat(40) })
  const pass = {
    completedFiles: 1,
    totalFiles: 2,
    reviewedLines: 4,
    priorFindings: 0,
    canContinue: false,
  }
  const first = {
    ...base,
    id: 'hist-first',
    phase: 'incomplete',
    pr: at('a'),
    createdAt: ago(300),
    updatedAt: ago(299),
    result: { ...base.result!, complete: false },
    series: { ...pass, pass: 1, nextId: 'hist-second' },
  }
  const second = {
    ...first,
    id: 'hist-second',
    createdAt: ago(240),
    updatedAt: ago(239),
    series: { ...pass, pass: 2, previousId: 'hist-first' },
  }
  const posted = {
    ...base,
    id: 'hist-posted',
    phase: 'completed',
    preview: false,
    pr: at('b'),
    createdAt: ago(180),
    updatedAt: ago(179),
  }
  const latest = {
    ...base,
    id: 'hist-latest',
    phase: 'failed',
    error: 'Provider timed out',
    result: undefined,
    diff: undefined,
    pr: at('b'),
    createdAt: ago(10),
    updatedAt: ago(9),
  }
  const older = {
    ...first,
    id: 'hist-old',
    createdAt: ago(900),
    updatedAt: ago(899),
    series: undefined,
  }
  return { runs: [latest, posted, second, first], older, others, title: base.pr.title }
}

async function mockInbox(
  page: Page,
  snapshot: Array<{ id: string }>,
  readable: Array<{ id: string }> = snapshot,
) {
  await page.route('**/api/status', (route) =>
    route.fulfill({ json: { auth: 'authenticated', username: 'operator', mode: 'local' } }),
  )
  await page.route('**/api/snapshot', (route) =>
    route.fulfill({ json: { reviews: snapshot, cursor: 0, repositories: [], providers: [] } }),
  )
  await page.route('**/api/events**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': hello\n\n' }),
  )
  await page.route('**/api/reviews/*', (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-1)
    const review = readable.find((r) => r.id === id)
    return review ? route.fulfill({ json: review }) : route.fulfill({ status: 404 })
  })
}

test('a long investigation keeps the latest file count and current work visible on desktop and phone', async ({
  page,
}) => {
  const now = Date.now()
  const seed = seedReviews(now)[0].review
  const activity = Array.from({ length: 75 }, (_, i) => ({
    phase: 'investigating',
    at: new Date(now - 100_000 + i * 1000).toISOString(),
    id: i + 1,
    message: `Investigated part ${i + 1} of 77`,
    completed: i + 1,
    total: 77,
    files: { completed: i + 1, total: 319 },
  }))
  const search = {
    phase: 'investigating',
    at: new Date(now).toISOString(),
    id: 76,
    tool: 'searchCode',
    message: 'Search for a related call',
  }
  const review = {
    ...seed,
    id: 'live-investigation',
    phase: 'investigating',
    result: undefined,
    activity: [...activity, search],
  }
  const row = { ...review, activity: [{ ...search, files: { completed: 75, total: 319 } }] }
  await mockInbox(page, [row], [review])
  await page.goto(`${baseUrl}/reviews/live-investigation?tab=activity`)
  const panel = page.locator('[data-live-panel]')
  await expect(panel).toContainText('75 of 319 files')
  await expect(panel).toContainText('Searched code')
  await expect(page.getByRole('list', { name: 'Reviews' })).toContainText('75/319 files')
  await expect(page.getByText('Investigated part 1 of 77', { exact: true })).toHaveCount(0)
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 800 })
    await expect(panel).toBeInViewport()
    await expect(panel).toContainText('75 of 319 files')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    )
  }
  await page.getByRole('button', { name: /Show .*earlier events/ }).click()
  const earlier = page.getByRole('region', { name: 'Earlier activity' })
  await expect(earlier).toContainText('Investigated part 1 of 77')
  expect(await earlier.evaluate((el) => el.clientHeight)).toBeLessThanOrEqual(300)
})

test('the inbox keeps one row per pull request and the history picker reaches every run', async ({
  page,
}) => {
  const { runs, others } = historyRuns(Date.now())
  await mockInbox(page, [...runs, ...others])
  await page.goto(`${baseUrl}/reviews`)
  const inbox = page.getByRole('list', { name: 'Reviews' })
  const rows = inbox.getByRole('link')
  await expect(rows).toHaveCount(others.length + 1)
  const row = inbox.locator('a[href*="/reviews/hist-"]')
  await expect(row).toHaveCount(1)
  await expect(row).toHaveAttribute('href', /\/reviews\/hist-latest/)
  await expect(row).toContainText('4 runs')
  await row.click()
  await expect(page).toHaveURL(/\/reviews\/hist-latest/)

  // Every run, newest first, with what a reader needs to tell them apart.
  const trigger = page.getByRole('button', { name: 'Review history' })
  await trigger.click()
  const picker = page.getByRole('dialog', { name: 'Review history' })
  await expect(picker).toBeVisible()
  const items = picker
    .getByRole('list', { name: 'Revisions of this pull request' })
    .getByRole('link')
  await expect(items).toHaveCount(4)
  await expect(items.nth(0)).toContainText('Failed')
  await expect(items.nth(0)).toContainText('Private')
  await expect(items.nth(0)).toContainText('Latest')
  await expect(picker.locator('[data-revision]').first()).toContainText('bbbbbbb')
  await expect(items.nth(1)).toContainText('Completed')
  await expect(items.nth(1)).toContainText('Posted')
  await expect(items.nth(1)).not.toContainText('Private')
  await expect(items.nth(2)).toContainText('Incomplete · Pass 2')
  await expect(items.nth(3)).toContainText('Incomplete · Pass 1')
  await expect(picker.locator('[data-revision]').last()).toContainText('aaaaaaa')
  await expect(items.nth(3)).toContainText(/\d+h ago|\dd ago/)
  await expect(picker).not.toContainText(/deleted|removed|expired/i)

  // Keyboard: focus starts on the open run, arrows move, Enter opens. No row is added.
  await expect(items.nth(0)).toHaveAttribute('aria-current', 'page')
  await expect(items.nth(0)).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(items.nth(1)).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/reviews\/hist-posted/)
  await expect(picker).toHaveCount(0)
  await expect(page.getByText('Published', { exact: true }).first()).toBeVisible()
  await expect(rows).toHaveCount(others.length + 1)
  await expect(inbox.locator('a[aria-current="page"]')).toHaveCount(0)
  await expect(inbox.locator('a[aria-current="true"]')).toHaveAttribute(
    'href',
    /\/reviews\/hist-latest/,
  )

  // An older pass opens the same way, keeps its own pass navigation and highlights the same row.
  await page.getByRole('button', { name: 'Review history' }).click()
  await items.filter({ hasText: 'Pass 1' }).click()
  await expect(page).toHaveURL(/\/reviews\/hist-first/)
  await expect(rows).toHaveCount(others.length + 1)
  await expect(inbox.locator('a[aria-current="true"]')).toHaveAttribute(
    'href',
    /\/reviews\/hist-latest/,
  )
  await page.getByRole('link', { name: 'Next pass' }).click()
  await expect(page).toHaveURL(/\/reviews\/hist-second/)
  await trigger.click()
  await items.filter({ hasText: 'Pass 1' }).click()
  await expect(page).toHaveURL(/\/reviews\/hist-first/)

  // J and K step through pull requests from an older run, and come back to the latest run.
  const hrefs = await rows.evaluateAll((links) => links.map((a) => a.getAttribute('href') ?? ''))
  const here = hrefs.findIndex((href) => href.includes('/reviews/hist-latest'))
  expect(here).toBeGreaterThanOrEqual(0)
  const neighbour = hrefs[here + 1] ?? hrefs[here - 1]
  expect(neighbour).toBeTruthy()
  const direction = hrefs[here + 1] ? ['j', 'k'] : ['k', 'j']
  await page.keyboard.press(direction[0] ?? 'j')
  await expect(page).toHaveURL(new RegExp(new URL(neighbour ?? '', baseUrl).pathname))
  await page.keyboard.press(direction[1] ?? 'k')
  await expect(page).toHaveURL(/\/reviews\/hist-latest/)
})

test('an older run points to the newer review, and its row opens the newest run', async ({
  page,
}) => {
  const { runs, others } = historyRuns(Date.now())
  await mockInbox(page, [...runs, ...others])
  await page.goto(`${baseUrl}/reviews/hist-posted?tab=diff`)
  const inbox = page.getByRole('list', { name: 'Reviews' })
  const notice = page.locator('[data-newer-review]')
  await expect(notice).toHaveText(/There is a newer review for the push at bbbbbbb\./)
  await expect(page.getByRole('status').filter({ has: notice })).toHaveAttribute(
    'aria-live',
    'polite',
  )
  // The row holds the open run with a lighter highlight, and is not the current page.
  const holder = inbox.locator('a[aria-current="true"]')
  await expect(holder).toHaveAttribute('href', /\/reviews\/hist-latest/)
  await expect(inbox.locator('a[aria-current="page"]')).toHaveCount(0)
  await expect(page).toHaveURL(/\/reviews\/hist-posted/)

  // Keyboard: the link is reachable and opens the newest run on the same tab.
  const open = notice.getByRole('link', { name: /Open it/ })
  await open.focus()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/reviews\/hist-latest\?.*tab=diff/)
  await expect(notice).toHaveCount(0)
  await expect(inbox.locator('a[aria-current="page"]')).toHaveAttribute(
    'href',
    /\/reviews\/hist-latest/,
  )

  // Clicking the row from an older run opens the newest run too.
  await page.goBack()
  await expect(page).toHaveURL(/\/reviews\/hist-posted/)
  await holder.click()
  await expect(page).toHaveURL(/\/reviews\/hist-latest/)

  // On a phone the line wraps inside the panel instead of widening the page.
  await page.goto(`${baseUrl}/reviews/hist-posted`)
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(notice).toBeInViewport({ ratio: 1 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})

test('search, filters, the palette and direct links see one entry per pull request', async ({
  page,
}) => {
  const { runs, others, title } = historyRuns(Date.now())
  await mockInbox(page, [...runs, ...others])
  await page.goto(`${baseUrl}/reviews`)
  const inbox = page.getByRole('list', { name: 'Reviews' })
  const row = inbox.locator('a[href*="/reviews/hist-"]')
  await expect(row).toHaveCount(1)

  // The row is findable by what it stands for, and by nothing twice.
  await page.keyboard.press('/')
  await page.getByRole('searchbox').fill(title.slice(0, 12))
  await expect(row).toHaveCount(1)
  await page.getByRole('searchbox').clear()
  await page.getByRole('combobox', { name: /Filter reviews/ }).click()
  await page.getByRole('option', { name: /Needs attention/ }).click()
  await expect(row).toHaveCount(1)
  await expect(row).toHaveAttribute('href', /hist-latest/)
  await page.getByRole('combobox', { name: /Filter reviews/ }).click()
  await page.getByRole('option', { name: /^Active/ }).click()
  await expect(row).toHaveCount(0)

  // A direct link to an older run still opens it, and the filter does not add its row back.
  await page.goto(`${baseUrl}/reviews/hist-first?f=active`)
  await expect(page.getByRole('button', { name: 'Review history' })).toBeVisible()
  await expect(page.getByRole('list', { name: 'Reviews' }).locator('a[href*="hist-"]')).toHaveCount(
    0,
  )
  await page.getByRole('button', { name: 'Review history' }).click()
  await page
    .getByRole('dialog', { name: 'Review history' })
    .getByRole('link')
    .filter({ hasText: 'Latest' })
    .click()
  await expect(page).toHaveURL(/\/reviews\/hist-latest\?f=active/)

  // The command palette lists the pull request once and opens its latest run.
  await page.goto(`${baseUrl}/reviews`)
  await expect(inbox).toBeVisible()
  await page.keyboard.press('Control+k')
  const palette = page.getByRole('dialog', { name: 'Command palette' })
  await palette.getByRole('combobox').fill(title.slice(0, 12))
  await expect(palette.getByRole('option').filter({ hasText: title })).toHaveCount(1)
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/reviews\/hist-latest/)
})

test('the history picker stays usable on a phone and never says older runs were deleted', async ({
  page,
}) => {
  const { runs, older, others } = historyRuns(Date.now())
  const filler = Array.from({ length: 200 }, (_, i) => ({
    ...others[0],
    id: `filler-${i}`,
    pr: { ...others[0].pr, number: 5000 + i },
  }))
  // The snapshot is full, so this pull request may have older runs outside it. One of them can
  // still be opened by link. It is listed in the picker but never becomes an inbox row.
  const snapshot = [...runs, ...filler]
  await mockInbox(page, snapshot, [...snapshot, older])
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`${baseUrl}/reviews/hist-old`)
  const trigger = page.getByRole('button', { name: 'Review history' })
  await expect(trigger).toBeInViewport({ ratio: 1 })
  await trigger.click()
  const picker = page.getByRole('dialog', { name: 'Review history' })
  await expect(picker).toBeVisible()
  const box = await picker.boundingBox()
  expect(box!.x).toBeGreaterThanOrEqual(0)
  expect(box!.x + box!.width).toBeLessThanOrEqual(390)
  const items = picker.getByRole('link')
  await expect(items).toHaveCount(5)
  await expect(items.last()).toHaveAttribute('aria-current', 'page')
  await expect(items.last()).toBeInViewport({ ratio: 1 })
  await expect(picker).toContainText('Older runs of this pull request may not be included.')
  await expect(picker).not.toContainText(/deleted|removed|expired/i)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  await page.keyboard.press('Escape')
  await expect(picker).toHaveCount(0)
  await expect(trigger).toBeFocused()

  // On a desktop width the same run highlights the pull request's row without adding one.
  await page.setViewportSize({ width: 1280, height: 800 })
  const inbox = page.getByRole('list', { name: 'Reviews' })
  await expect(inbox.locator('a[aria-current="true"]')).toHaveAttribute(
    'href',
    /\/reviews\/hist-latest/,
  )
  await expect(inbox.getByRole('link')).toHaveCount(1 + filler.length)
})

test('reader keeps the chosen finding across diff, reload and scrolling, and asks before a paid re-run', async ({
  page,
}) => {
  const seed = seedReviews(Date.now())[0].review
  const first = seed.result!.findings[0]
  const reviewed = {
    ...seed,
    id: 'reader',
    result: {
      ...seed.result!,
      findings: [
        first,
        { ...first, title: 'Second finding on an independent path', severity: 'minor' as const },
      ],
      summary: 'Summary. '.repeat(350),
    },
  }
  await mockInbox(page, [reviewed])
  const writes: Array<string> = []
  page.on('request', (req) => {
    if (req.method() === 'POST') {
      writes.push(req.url())
    }
  })
  await page.goto(`${baseUrl}/reviews/reader`)
  await page.getByRole('button', { name: /Choose finding/ }).click()
  await page.getByRole('button', { name: /Second finding on an independent path/ }).click()
  await expect(page.getByRole('heading', { name: /Second finding/ })).toBeVisible()
  await page.getByRole('button', { name: 'View in diff' }).click()
  await page.getByRole('tab', { name: /Findings/ }).click()
  await page.reload()
  await expect(page.getByRole('heading', { name: /Second finding/ })).toBeVisible()
  const pane = page.getByRole('tabpanel', { name: /Findings/ })
  const top = (await pane.boundingBox())!.y
  await pane.evaluate((el) => {
    el.scrollTop = 230
  })
  await expect(pane).toHaveJSProperty('scrollTop', 230)
  await expect(page.locator('[data-review-header]')).toHaveAttribute('data-compact', 'false')
  expect((await pane.boundingBox())!.y).toBe(top)
  await page.getByRole('button', { name: 'Review options' }).click()
  await page.getByRole('button', { name: 'Re-run' }).click()
  const dialog = page.getByRole('dialog', { name: 'Run another review?' })
  await expect(dialog).toContainText('provider charges')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(writes).toEqual([])
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: 'Focus mode' }).click()
  await expect(page.locator('[data-review-header]')).toHaveAttribute('data-compact', 'true')
  await page.getByRole('button', { name: 'Exit focus mode' }).click()
  await expect(page.locator('[data-review-header]')).toHaveAttribute('data-compact', 'false')
})

test('repository history searches older reviews and preserves the query on return', async ({
  page,
}) => {
  const seed = seedReviews(Date.now())[0].review
  const repo = { id: 'a', fullName: seed.repo, installationId: 1, enabled: false, publish: false }
  const record = {
    id: 'outside',
    pr: seed.pr,
    phase: seed.phase,
    preview: true,
    model: seed.model,
    createdAt: seed.createdAt,
    findings: 1,
    publicationIssue: false,
  }
  const latest = {
    ...record,
    id: 'recent',
    pr: { ...record.pr, number: 932, title: 'A newer review' },
  }
  await page.route('**/api/status', (route) =>
    route.fulfill({
      json: {
        auth: 'authenticated',
        username: 'operator',
        mode: 'local',
        github: { slug: 'test', appId: '1' },
      },
    }),
  )
  await page.route('**/api/events**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': hello\n\n' }),
  )
  await page.route('**/api/snapshot', (route) =>
    route.fulfill({
      json: {
        cursor: 0,
        providers: [],
        repositories: [repo],
        reviews: [{ ...seed, id: latest.id, pr: latest.pr }],
      },
    }),
  )
  await page.route('**/api/reviews/recent', (route) =>
    route.fulfill({ json: { ...seed, id: latest.id, pr: latest.pr } }),
  )
  await page.route('**/api/reviews/outside', (route) =>
    route.fulfill({ json: { ...seed, id: record.id } }),
  )
  await page.route('**/api/reviews/*/pull-status', (route) =>
    route.fulfill({
      json: { state: 'open', headSha: record.pr.headSha, baseSha: record.pr.baseSha },
    }),
  )
  await page.route('**/api/repositories/a/reviews*', (route) => {
    const search = new URL(route.request().url()).searchParams
    return route.fulfill({
      json:
        search.get('after') === latest.id || search.get('q') === `#${record.pr.number}`
          ? { items: [record] }
          : {
              items: [latest],
              next: latest.id,
              fixes: { days: 90, posted: 12, fixed: 7, open: 2 },
            },
    })
  })
  await page.route('**/api/repository-defaults', (route) =>
    route.fulfill({ json: { mode: 'manual', summary: 'comment' } }),
  )
  const unauthorized: Array<string> = []
  page.on('response', (r) => {
    if (r.status() === 401) {
      unauthorized.push(r.url())
    }
  })
  await stubLearnings(page, [])
  await page.goto(`${baseUrl}/repositories`)
  await page.getByRole('link', { name: `View reviews for ${repo.fullName}` }).click()
  const list = page.getByRole('list', { name: 'Repository reviews' })
  await expect(list.getByRole('link')).toHaveCount(1)
  await expect(page.getByText('7 of 12 comments confirmed fixed (58%)')).toBeVisible()
  await expect(page.getByText('2 still present, 3 not confirmed either way.')).toBeVisible()
  await page.getByRole('button', { name: 'Load older reviews' }).click()
  await expect(list.getByRole('link')).toHaveCount(2)
  await expect(page.getByText('confirmed fixed')).toBeVisible()
  await page.getByRole('searchbox').fill(`#${record.pr.number}`)
  await expect(list.getByRole('link')).toHaveCount(1)
  await expect(page.getByText('confirmed fixed')).toHaveCount(0)
  await list.getByRole('link', { name: new RegExp(record.pr.title) }).click()
  await expect(page.getByRole('heading', { name: '1 finding' })).toBeVisible()
  await page.getByRole('link', { name: 'Back to repository reviews' }).click()
  await expect(page.getByRole('searchbox')).toHaveValue(`#${record.pr.number}`)
  expect(unauthorized).toEqual([])
})

test('live PR state and author image stay separate from the saved review and its commit', async ({
  page,
}) => {
  const seed = seedReviews(Date.now())[0].review
  const review = {
    ...seed,
    id: 'live-state',
    preview: true,
    phase: 'completed',
    pr: { ...seed.pr, draft: false, fork: false },
  }
  const confirmation = '1'.repeat(64)
  let requests = 0
  let live = {
    state: 'merged',
    headSha: review.pr.headSha,
    baseSha: review.pr.baseSha,
    authorId: 1234,
    mergeable: true,
  }
  await page.route('**/api/status', (route) =>
    route.fulfill({
      json: {
        auth: 'authenticated',
        username: 'operator',
        mode: 'local',
        github: { appId: '1', slug: 'renamed-review-app' },
      },
    }),
  )
  await page.route('**/api/events**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': hello\n\n' }),
  )
  await page.route('**/api/snapshot', (route) =>
    route.fulfill({ json: { cursor: 0, reviews: [review], repositories: [], providers: [] } }),
  )
  await page.route('**/api/reviews/live-state', (route) => route.fulfill({ json: review }))
  await page.route('**/api/reviews/live-state/publication', (route) =>
    route.fulfill({ json: { confirmation, body: 'Saved summary', comments: [] } }),
  )
  let release!: () => void
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/reviews/live-state/pull-status', async (route) => {
    requests++
    if (requests > 1) {
      await hold
    }
    return route.fulfill({ json: live })
  })
  await page.route('**/api/avatars/1234', (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      ),
    }),
  )
  await page.route('**/api/avatars/5678', (route) => route.fulfill({ status: 404 }))
  await page.goto(`${baseUrl}/reviews/live-state`)
  const mark = page.locator('header [data-pr-state]')
  await expect(mark).toHaveText('Merged')
  await expect(mark).toHaveClass(/text-primary/)
  await expect(page.getByRole('list', { name: 'Reviews' }).locator('[data-pr-state]')).toHaveText(
    'Merged',
  )
  const avatar = page.locator('img[src="/api/avatars/1234"]')
  await expect(avatar).toHaveCount(2)
  await expect
    .poll(() =>
      avatar.evaluateAll((images) =>
        images.every((img) => 'naturalWidth' in img && img.naturalWidth === 1),
      ),
    )
    .toBe(true)
  expect(requests).toBe(1)
  await page.getByRole('tab', { name: 'GitHub preview' }).click()
  await expect(page.getByText(/This pull request is merged/)).toBeVisible()
  await expect(page.getByText('renamed-review-app', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Publish to GitHub' })).toHaveCount(0)
  live = { ...live, state: 'open', headSha: 'd'.repeat(40), mergeable: false, authorId: 5678 }
  await page.setViewportSize({ width: 320, height: 780 })
  await page.reload()
  await expect(mark).toHaveText('Merged')
  await expect(avatar).toHaveCount(1)
  release()
  await expect(mark).toHaveText('Open · Conflicts')
  await expect(mark).toHaveClass(/text-warning/)
  await expect(page.getByText('Newer commits')).toBeVisible()
  await expect(page.getByText(/Review the current revision before publishing/)).toBeVisible()
  await expect(page.locator('img[src="/api/avatars/5678"]')).toHaveCount(0)
  await expect(page.getByText(review.pr.headSha.slice(0, 7), { exact: true })).toBeVisible()
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(1)
})

test('new review requires a visible selection and fresh fork consent for the exact revision', async ({
  page,
}) => {
  const reviews = seedReviews(Date.now()).map((item) => item.review)
  const prior = reviews[0]
  const repo = {
    id: 'ledger',
    fullName: prior.repo,
    installationId: 1,
    enabled: false,
    publish: false,
  }
  const provider = {
    id: 'local',
    name: 'Local',
    model: 'review-model',
    baseUrl: 'https://example.invalid/v1',
    hasKey: false,
  }
  let pr = { ...prior.pr, fork: true, draft: false }
  const failed = {
    ...prior,
    pr,
    phase: 'failed',
    result: undefined,
    error:
      'No part of the change could be reviewed: request or token budget exhausted before this part',
  }
  await page.route('**/api/status', (route) =>
    route.fulfill({
      json: {
        auth: 'authenticated',
        username: 'operator',
        mode: 'local',
        github: { slug: 'review-app', appId: '1' },
      },
    }),
  )
  await page.route('**/api/snapshot', (route) =>
    route.fulfill({
      json: {
        cursor: 0,
        reviews: [failed, ...reviews.slice(1)],
        repositories: [repo],
        providers: [provider],
      },
    }),
  )
  await page.route('**/api/events**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': hello\n\n' }),
  )
  await stubReviewSettings(page)
  await page.route('**/api/repositories/ledger/pulls', (route) =>
    route.fulfill({ json: [pr, ...reviews.slice(1).map((r) => r.pr)] }),
  )
  await page.route('**/api/reviews/*/pull-status', (route) =>
    route.fulfill({ status: 502, json: { error: 'No live status' } }),
  )
  await page.route('**/api/reviews', (route) =>
    route.fulfill({ json: { ...failed, pr, id: 'private-run', preview: true } }),
  )
  await page.route(`**/api/reviews/${prior.id}`, (route) => route.fulfill({ json: failed }))
  await page.route('**/api/reviews/private-run', (route) =>
    route.fulfill({ json: { ...failed, pr, id: 'private-run', preview: true } }),
  )
  await page.goto(`${baseUrl}/reviews`)
  await expect(page.getByRole('list', { name: 'Reviews' })).toBeVisible()
  await page.getByRole('link', { name: 'New review', exact: true }).click()
  await expect(page.getByRole('link', { name: 'View review · Failed' })).toBeVisible()
  const dialog = page.getByRole('dialog')
  await expect(dialog.locator('select')).toHaveCount(0)
  await dialog.getByRole('combobox', { name: 'Model' }).click()
  await page.getByRole('option', { name: /review-model/ }).click()
  await dialog.getByText(pr.title, { exact: true }).click()
  const start = page.getByRole('button', { name: 'Start private review' })
  const trust = page.getByRole('checkbox')
  await expect(start).toBeDisabled()
  await trust.check()
  await expect(start).toBeEnabled()
  await dialog.getByRole('button', { name: 'Change pull request' }).click()
  await dialog.getByRole('searchbox').fill('not-in-the-list')
  await expect(start).toBeDisabled()
  await dialog.getByRole('searchbox').clear()
  pr = { ...pr, headSha: 'f'.repeat(40) }
  await page.getByRole('button', { name: 'Refresh pull requests' }).click()
  await expect(trust).not.toBeChecked()
  await expect(start).toBeDisabled()
  await page.setViewportSize({ width: 390, height: 844 })
  await trust.check()
  await expect(start).toBeEnabled()
  // One private pass. The model names where code goes and that it may cost money.
  await expect(dialog.getByRole('switch', { name: /continue/i })).toHaveCount(0)
  await expect(dialog.getByText(/Your provider may charge/)).toBeVisible()
  await expect(dialog.getByRole('combobox', { name: 'Repository' })).toHaveValue(repo.fullName)
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  const request = page.waitForRequest(
    (r) => r.method() === 'POST' && r.url() === `${baseUrl}/api/reviews`,
  )
  await start.click()
  expect((await request).postDataJSON()).toEqual({
    repositoryId: repo.id,
    providerId: provider.id,
    headSha: pr.headSha,
    number: pr.number,
  })
  await expect(page.getByRole('button', { name: 'Retry review' })).toBeVisible()
  await expect(page.getByText(/first group of changes/)).toBeVisible()
  await expect(page.getByText('Private', { exact: true })).toBeVisible()
})

test('one-time publish asks for confirmation, posts only a plan digest and leaves automation off', async ({
  page,
}) => {
  const seed = seedReviews(Date.now())[0].review
  const review = {
    ...seed,
    id: 'publish-once',
    preview: true,
    phase: 'completed',
    pr: { ...seed.pr, draft: false, fork: false },
  }
  const repo = {
    id: 'repo',
    fullName: review.repo,
    installationId: 1,
    enabled: false,
    publish: false,
  }
  const confirmation = '1'.repeat(64)
  const writes: Array<unknown> = []
  await page.route('**/api/status', (route) =>
    route.fulfill({
      json: {
        auth: 'authenticated',
        username: 'operator',
        mode: 'local',
        github: { appId: '1', slug: 'rook' },
      },
    }),
  )
  await page.route('**/api/events**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': hello\n\n' }),
  )
  await page.route('**/api/snapshot', (route) =>
    route.fulfill({ json: { cursor: 0, reviews: [review], repositories: [repo], providers: [] } }),
  )
  await page.route('**/api/reviews/publish-once/pull-status', (route) =>
    route.fulfill({
      json: { state: 'open', headSha: review.pr.headSha, baseSha: review.pr.baseSha },
    }),
  )
  await page.route('**/api/reviews/publish-once', (route) => route.fulfill({ json: review }))
  await page.route('**/api/reviews/publish-once/publication', (route) =>
    route.fulfill({
      json: {
        body: 'Proposed summary',
        comments: [{ path: 'src/accounts/store.ts', line: 24, body: 'Confirmed issue' }],
        ...(review.preview ? { confirmation } : null),
      },
    }),
  )
  await page.route('**/api/reviews/publish-once/publish', (route) => {
    expect(route.request().method()).toBe('POST')
    review.preview = false
    review.updatedAt = new Date().toISOString()
    return route.fulfill({ json: review })
  })
  page.on('request', (req) => {
    if (req.method() !== 'GET') {
      writes.push([new URL(req.url()).pathname, req.postDataJSON()])
    }
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`${baseUrl}/reviews/publish-once?tab=github`)
  const button = page.getByRole('button', { name: 'Publish to GitHub' })
  await expect(page.getByText('Proposed summary')).toBeVisible()
  await button.click()
  const dialog = page.getByRole('dialog', { name: 'Post this review to GitHub?' })
  await expect(dialog).toContainText(review.repo)
  await expect(dialog).toContainText(`#${review.pr.number}`)
  await expect(dialog).toContainText(review.pr.headSha.slice(0, 7))
  await expect(dialog).toContainText('1 inline comment')
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)
  expect(writes).toEqual([])
  await button.click()
  await dialog.getByRole('button', { name: 'Publish now' }).click()
  await expect(page.getByText('Published', { exact: true }).first()).toBeVisible()
  await expect(button).toHaveCount(0)
  expect(writes).toEqual([['/api/reviews/publish-once/publish', { confirmation }]])
})

test('GitHub posting requires explicit per-repository confirmation, and turning automation off clears it', async ({
  page,
}) => {
  const repos = ['client', 'server'].map((id) => ({
    id,
    fullName: `orbit/${id}`,
    enabled: false,
    publish: false,
    installationId: 1,
  }))
  const changes: Array<{ id: string; enabled: boolean; publish: boolean }> = []
  await stubLearnings(page, [])
  await page.route('**/api/repository-defaults', (route) =>
    route.fulfill({ json: { mode: 'manual', summary: 'comment' } }),
  )
  await page.route('**/api/status', (route) =>
    route.fulfill({
      json: {
        auth: 'authenticated',
        username: 'operator',
        mode: 'local',
        github: { slug: 'review-app', appId: '1' },
      },
    }),
  )
  await page.route('**/api/snapshot', (route) =>
    route.fulfill({ json: { cursor: 0, providers: [], repositories: repos, reviews: [] } }),
  )
  await page.route('**/api/events**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': hello\n\n' }),
  )
  await page.route('**/api/repositories/*', (route) => {
    const request = route.request()
    const repo = repos.find((r) => request.url().endsWith(`/${r.id}`))
    if (!repo || request.method() !== 'PATCH') {
      return route.abort()
    }
    const payload: unknown = request.postDataJSON()
    if (
      !payload ||
      typeof payload !== 'object' ||
      !('enabled' in payload) ||
      !('publish' in payload) ||
      typeof payload.enabled !== 'boolean' ||
      typeof payload.publish !== 'boolean'
    ) {
      return route.abort()
    }
    const { enabled, publish } = payload
    changes.push({ id: repo.id, enabled, publish })
    Object.assign(repo, { enabled, publish })
    return route.fulfill({ json: repo })
  })
  await page.route('**/api/repositories/client/base-branches', (route) => {
    expect(route.request().method()).toBe('PATCH')
    expect(route.request().postDataJSON()).toEqual({ baseBranches: ['^release/.*$'] })
    Object.assign(repos[0], { baseBranches: ['^release/.*$'] })
    return route.fulfill({ json: repos[0] })
  })
  await page.route('**/api/repositories/client/path-filters', (route) => {
    expect(route.request().method()).toBe('PATCH')
    expect(route.request().postDataJSON()).toEqual({ pathFilters: ['src/**', '!src/generated/**'] })
    Object.assign(repos[0], { pathFilters: ['src/**', '!src/generated/**'] })
    return route.fulfill({ json: repos[0] })
  })
  const placement: Array<boolean> = []
  await page.route('**/api/repositories/client/description-summary', (route) => {
    const enabled = placement.length === 0
    expect(route.request().method()).toBe('PATCH')
    expect(route.request().postDataJSON()).toEqual({ descriptionSummary: enabled })
    placement.push(enabled)
    Object.assign(repos[0], { descriptionSummary: enabled })
    return route.fulfill({ json: repos[0] })
  })
  await page.route('**/api/repositories/client/progress', (route) => {
    expect(route.request().method()).toBe('PATCH')
    expect(route.request().postDataJSON()).toEqual({ progressChecks: false, progressComment: true })
    Object.assign(repos[0], { progressChecks: false, progressComment: true })
    return route.fulfill({ json: repos[0] })
  })
  await page.goto(`${baseUrl}/repositories`)
  const check = page.getByRole('switch', { name: 'Status check for orbit/client' })
  await expect(check).toBeChecked()
  await check.click()
  await expect(check).not.toBeChecked()
  await expect(
    page.getByRole('switch', { name: 'Progress comment for orbit/client' }),
  ).toBeChecked()
  // Only the open repository's settings are on screen.
  await expect(page.getByRole('switch', { name: 'Status check for orbit/server' })).toHaveCount(0)
  expect(changes).toEqual([])
  await page.getByRole('combobox', { name: 'Target branches for orbit/client' }).click()
  await page.getByRole('option', { name: 'Default branch and patterns' }).click()
  await page.getByRole('textbox', { name: 'Branch patterns' }).fill('^release/.*$')
  await page.getByRole('button', { name: 'Save branches' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(
    page.getByRole('button', { name: 'Edit branch patterns for orbit/client' }),
  ).toContainText('1 pattern')
  expect(changes).toEqual([])
  await page.getByRole('button', { name: 'Edit path filters for orbit/client' }).click()
  await page.getByRole('textbox', { name: 'Patterns' }).fill('src/**\n!src/generated/**')
  await page.getByRole('button', { name: 'Save filters' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByText('2 filters', { exact: true })).toBeVisible()
  const mode = page.getByRole('combobox', { name: 'Reviews for orbit/client' })
  const summary = page
    .getByRole('group', { name: 'Settings for orbit/client' })
    .getByRole('combobox', { name: 'Summary placement' })
  await expect(summary).toContainText('Walkthrough comment')
  await summary.click()
  await page.getByRole('option', { name: /^PR description/ }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(placement).toEqual([])
  await summary.click()
  await page.getByRole('option', { name: /^PR description/ }).click()
  await dialog.getByRole('button', { name: 'Turn on' }).click()
  await expect(summary).toContainText('PR description')
  await expect(mode).toContainText('Manual only')
  await summary.click()
  await page.getByRole('option', { name: /^Walkthrough comment/ }).click()
  await expect(summary).toContainText('Walkthrough comment')
  expect(placement).toEqual([true, false])
  await mode.click()
  await page.getByRole('option', { name: /^Automatic · Private/ }).click()
  await expect(mode).toContainText('Automatic · Private')
  await mode.click()
  await page.getByRole('option', { name: /^Automatic · Publish/ }).click()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(changes).toEqual([{ id: 'client', enabled: true, publish: false }])
  await mode.click()
  await page.getByRole('option', { name: /^Automatic · Publish/ }).click()
  await expect(dialog).toContainText('a progress comment')
  await expect(dialog).not.toContainText('a status check and')
  await dialog.getByRole('button', { name: 'Allow posting' }).click()
  await expect(mode).toContainText('Automatic · Publish')
  const list = page.getByRole('list', { name: 'Repositories' })
  await expect(list.getByRole('link').first()).toContainText('Automatic · Publish to GitHub')
  await list.getByRole('link', { name: /orbit\/server/ }).click()
  await expect(page).toHaveURL(/repo=server/)
  await expect(page.getByRole('combobox', { name: 'Reviews for orbit/server' })).toContainText(
    'Manual only',
  )
  await list.getByRole('link', { name: /orbit\/client/ }).click()
  await mode.click()
  await page.getByRole('option', { name: /^Manual only/ }).click()
  await expect(mode).toContainText('Manual only')
  expect(changes.slice(1)).toEqual([
    { id: 'client', enabled: true, publish: true },
    { id: 'client', enabled: false, publish: false },
  ])
  // A phone shows the list, then one repository, and back restores the search.
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`${baseUrl}/repositories?q=orbit`)
  await expect(page.getByLabel('Filter repositories')).toHaveValue('orbit')
  await expect(page.getByRole('group', { name: /^Settings for/ })).toBeHidden()
  await page.getByRole('link', { name: /orbit\/server/ }).click()
  const rowAction = page.getByRole('link', { name: 'New review for orbit/server' })
  await expect(rowAction).toBeInViewport({ ratio: 1 })
  await expect(page.getByLabel('Filter repositories')).toBeHidden()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  )
  await page.getByRole('link', { name: 'Back to repositories' }).click()
  await expect(page.getByLabel('Filter repositories')).toHaveValue('orbit')
  await expect(page.getByRole('group', { name: /^Settings for/ })).toBeHidden()
  await page.getByRole('button', { name: 'Navigation menu' }).click()
  await page.getByRole('menuitem', { name: 'Providers' }).click()
  await expect(page.getByRole('heading', { name: 'Providers', exact: true })).toBeVisible()
  await page.goBack()
  await expect(page.getByRole('heading', { name: 'Repositories', exact: true })).toBeVisible()
})

test('a new push links to the previous review and keeps unconfirmed concerns visible', async ({
  page,
}) => {
  const seed = seedReviews(Date.now())[0].review
  const first = { ...seed, id: 'baseline', preview: true }
  const next = {
    ...first,
    id: 'next',
    createdAt: new Date().toISOString(),
    pr: { ...seed.pr, headSha: 'd'.repeat(40) },
    result: {
      ...seed.result!,
      findings: [],
      followUp: {
        previousId: first.id,
        head: first.pr.headSha,
        changedFiles: 1,
        impactedFiles: 1,
        reusedFiles: 1,
        findings: [
          {
            path: 'src/ui.ts',
            line: 9,
            status: 'unconfirmed',
            title: 'Previous rendering concern',
          },
        ],
      },
      changeMap: {
        files: 3,
        links: 1,
        areas: [{ path: 'src/ui', files: 3 }],
        contracts: ['src/ui.ts'],
      },
    },
  }
  await page.route('**/api/status', (route) =>
    route.fulfill({ json: { auth: 'authenticated', username: 'operator', mode: 'local' } }),
  )
  await page.route('**/api/events**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': hello\n\n' }),
  )
  await page.route('**/api/snapshot', (route) =>
    route.fulfill({ json: { cursor: 0, reviews: [next, first], providers: [], repositories: [] } }),
  )
  await page.route('**/api/reviews/next', (route) => route.fulfill({ json: next }))
  await page.route('**/api/reviews/baseline', (route) => route.fulfill({ json: first }))
  await page.goto(`${baseUrl}/reviews/next`)
  await expect(page.getByRole('list', { name: 'Reviews' })).toContainText('Recheck earlier finding')
  await page.setViewportSize({ width: 390, height: 844 })
  const panel = page.getByRole('region', { name: 'Since the previous review' })
  await expect(panel).toContainText('Previous rendering concern')
  await expect(panel).toContainText('Rook didn’t confirm it was fixed')
  await expect(page.getByRole('heading', { name: 'No issues found' })).toHaveCount(0)
  await panel.getByRole('link', { name: 'Open previous review' }).click()
  await expect(page).toHaveURL(`${baseUrl}/reviews/baseline`)
  await expect(page.getByRole('heading', { name: '1 finding' })).toBeVisible()
})

test('a private continuation needs confirmation and keeps the previous pass accessible', async ({
  page,
}) => {
  const seed = seedReviews(Date.now()).map((x) => x.review)
  const first = {
    ...seed[0],
    phase: 'incomplete',
    id: 'pass-one',
    series: {
      pass: 1,
      completedFiles: 2,
      totalFiles: 3,
      reviewedLines: 8,
      priorFindings: 0,
      canContinue: true,
    },
  }
  const second = {
    ...seed[1],
    pr: first.pr,
    id: 'pass-two',
    diff: 'diff --git a/last.ts b/last.ts\n--- a/last.ts\n+++ b/last.ts\n@@ -0,0 +1 @@\n+const end = 1\n',
    preview: true,
    series: {
      pass: 2,
      previousId: first.id,
      completedFiles: 3,
      totalFiles: 3,
      reviewedLines: 9,
      priorFindings: 1,
      canContinue: false,
    },
  }
  let starts = 0
  await page.route('**/api/status', (route) =>
    route.fulfill({ json: { auth: 'authenticated', username: 'operator', mode: 'local' } }),
  )
  await page.route('**/api/events**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': hello\n\n' }),
  )
  await page.route('**/api/snapshot', (route) =>
    route.fulfill({
      json: {
        cursor: 0,
        reviews: starts ? [second, first] : [first],
        repositories: [],
        providers: [],
      },
    }),
  )
  await page.route('**/api/reviews/pass-one', (route) => route.fulfill({ json: first }))
  await page.route('**/api/reviews/pass-two', (route) => route.fulfill({ json: second }))
  await page.route('**/api/reviews/pass-one/continue', (route) => {
    expect(route.request().method()).toBe('POST')
    expect(route.request().postDataJSON()).toEqual({})
    starts++
    return route.fulfill({ json: second })
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`${baseUrl}/reviews/pass-one`)
  const proceed = page.getByRole('button', { name: 'Continue review' })
  await proceed.click()
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  expect(starts).toBe(0)
  await proceed.click()
  await page.getByRole('button', { name: 'Start another pass' }).click()
  await expect(page).toHaveURL(`${baseUrl}/reviews/pass-two`)
  const history = page.getByRole('button', { name: 'Review history' })
  await history.click()
  const scope = page.getByRole('group', { name: 'Review scope' })
  await expect(scope.getByRole('button', { name: 'Whole review' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await page.keyboard.press('Escape')
  await expect(page.getByRole('region', { name: 'Review series' })).toHaveCount(0)
  await expect(page.getByText('3 files', { exact: true })).toHaveAttribute(
    'title',
    /across 2 passes/,
  )
  await expect(page.getByRole('tab', { name: /Diff.*3/ })).toBeVisible()
  await page.getByRole('button', { name: 'View in diff' }).click()
  await expect(page.locator('[data-target]')).toHaveAttribute('data-path', 'src/accounts/store.ts')
  await expect(page.locator('[data-target]')).toBeInViewport()
  await expect(page.locator('[data-diff-file-header]')).toHaveCount(3)
  await history.click()
  await scope.getByRole('button', { name: 'This pass' }).click()
  await expect(page.locator('[data-diff-file-header]')).toHaveCount(1)
  await page.getByRole('tab', { name: /Findings/ }).click()
  await expect(page.getByRole('heading', { name: 'No new issues in this pass' })).toBeVisible()
  expect(starts).toBe(1)
  await history.click()
  await page.locator('[data-history-id=pass-one] > a').click()
  await expect(page).toHaveURL(`${baseUrl}/reviews/pass-one`)
})

const largePatch = () =>
  Array.from({ length: 320 }, (_, i) => {
    const path = `src/module-${i}.ts`
    const rows = i < 3 ? 2400 : 70
    const content = Array.from(
      { length: rows },
      (_, j) => `+export const n_${j} = computeValue(${i}, 'label-${j}')`,
    ).join('\n')
    return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1,${rows} @@\n${content}\n`
  }).join('')

test('a partial continuation shows the full captured PR and earlier finding before it finishes', async ({
  page,
}) => {
  const seed = seedReviews(Date.now())[0].review
  const patch = largePatch()
  const stage = { requests: 2, toolCalls: 1, inputTokens: 300, outputTokens: 80 }
  const root = {
    ...seed,
    id: 'root-run',
    phase: 'incomplete',
    diff: undefined,
    result: {
      ...seed.result!,
      complete: false,
      findings: [{ ...seed.result!.findings[0], path: 'src/module-130.ts', line: 48 }],
      coverage: {
        filesPlanned: 320,
        filesCompleted: 260,
        changedLines: 29_390,
        reviewedLines: 25_190,
        groupsPlanned: 23,
        groupsCompleted: 7,
        contextRetries: 0,
        contextWindowTokens: 1_000_000,
      },
      diagnostics: {
        stages: { investigation: stage, synthesis: stage, verification: stage },
        stops: [{ stage: 'investigation', code: 'needs-context' }],
      },
    },
    series: {
      pass: 1,
      completedFiles: 260,
      totalFiles: 320,
      reviewedLines: 25_190,
      priorFindings: 0,
      canContinue: false,
      nextId: 'partial-run',
    },
  }
  const current = {
    ...root,
    id: 'partial-run',
    result: {
      ...root.result,
      findings: [],
      coverage: {
        ...root.result.coverage,
        filesPlanned: 60,
        filesCompleted: 46,
        changedLines: 4200,
        reviewedLines: 3220,
      },
    },
    series: {
      pass: 2,
      completedFiles: 306,
      totalFiles: 320,
      reviewedLines: 28_410,
      priorFindings: 1,
      canContinue: true,
      previousId: root.id,
    },
  }
  await page.route('**/api/status', (route) =>
    route.fulfill({ json: { auth: 'authenticated', username: 'operator', mode: 'local' } }),
  )
  await page.route('**/api/events**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': hello\n\n' }),
  )
  await page.route('**/api/snapshot', (route) =>
    route.fulfill({
      json: { cursor: 0, reviews: [current, root], repositories: [], providers: [] },
    }),
  )
  await page.route('**/api/reviews/root-run', (route) =>
    route.fulfill({ json: { ...root, diff: patch } }),
  )
  await page.route('**/api/reviews/partial-run', (route) =>
    route.fulfill({
      json: { ...current, diff: patch.slice(patch.indexOf('diff --git a/src/module-260.ts')) },
    }),
  )
  await page.goto(`${baseUrl}/reviews/partial-run`)
  await expect(page.getByRole('tab', { name: /Diff.*320/ })).toBeVisible()
  await expect(page.getByRole('tab', { name: /Findings.*1/ })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Review series' })).toContainText(
    '306 of 320 files reviewed',
  )
  await expect(page.getByText(/14 files remaining/)).toBeVisible()
  await expect(page.getByText(/980 changed lines remaining/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Continue review' })).toBeVisible()
  await page.getByRole('button', { name: 'View in diff' }).click()
  await expect(page.locator('[data-target]')).toHaveAttribute('data-path', 'src/module-130.ts')
  await expect(page.locator('[data-target]')).toBeInViewport()
  await page.getByRole('button', { name: 'Review history' }).click()
  await page.getByRole('button', { name: 'This pass', exact: true }).click()
  await expect(page.getByRole('tab', { name: /Diff.*60/ })).toBeVisible()
  await expect(page.getByRole('tab', { name: /Findings.*0/ })).toBeVisible()
})

test('a completed 320-file series opens earlier findings in the virtualized diff, without refetching overlapping passes', async ({
  page,
}) => {
  const seed = seedReviews(Date.now())[0].review
  const patch = largePatch()
  const previous = {
    ...seed,
    id: 'earlier',
    phase: 'incomplete',
    diff: undefined,
    result: {
      ...seed.result!,
      complete: false,
      findings: [{ ...seed.result!.findings[0], path: 'src/module-130.ts', line: 48 }],
    },
    series: {
      pass: 1,
      completedFiles: 300,
      totalFiles: 320,
      reviewedLines: 27_990,
      priorFindings: 0,
      canContinue: false,
    },
  }
  const middle = {
    ...previous,
    id: 'middle',
    result: { ...previous.result, findings: [] },
    series: {
      ...previous.series,
      pass: 2,
      previousId: 'earlier',
      priorFindings: 1,
      completedFiles: 319,
      reviewedLines: 29_320,
    },
  }
  const final = {
    ...middle,
    id: 'last',
    phase: 'completed',
    result: { ...middle.result, complete: true },
    series: {
      ...middle.series,
      pass: 3,
      previousId: 'middle',
      completedFiles: 320,
      reviewedLines: 29_390,
    },
  }
  const fetched: Array<string> = []
  await page.route('**/api/status', (route) =>
    route.fulfill({ json: { auth: 'authenticated', username: 'operator', mode: 'local' } }),
  )
  await page.route('**/api/events**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': hello\n\n' }),
  )
  await page.route('**/api/snapshot', (route) =>
    route.fulfill({
      json: { cursor: 0, reviews: [final, middle, previous], providers: [], repositories: [] },
    }),
  )
  await page.route('**/api/reviews/*', (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-1) ?? ''
    fetched.push(id)
    if (id === 'earlier') {
      return route.fulfill({ json: { ...previous, diff: patch } })
    }
    if (id === 'last') {
      return route.fulfill({
        json: { ...final, diff: patch.slice(patch.lastIndexOf('diff --git ')) },
      })
    }
    return route.fulfill({ status: 404 })
  })
  await page.goto(`${baseUrl}/reviews/last`)
  await expect(page.getByRole('list', { name: 'Reviews' }).getByRole('link')).toHaveCount(1)
  await expect(page.getByRole('tab', { name: /Diff.*320/ })).toBeVisible()
  await page.getByRole('button', { name: 'View in diff' }).click()
  const target = page.locator('[data-target]')
  await expect(target).toHaveAttribute('data-path', 'src/module-130.ts')
  await expect(target).toHaveAttribute('data-line', '48')
  await expect(target).toBeInViewport()
  await expect(page.locator('[data-diff-finding]')).toBeInViewport()
  expect(await page.locator('[data-line]').count()).toBeLessThan(300)
  expect(fetched).not.toContain('middle')
  expect(fetched.filter((x) => x === 'earlier')).toHaveLength(1)
})

test('a large diff renders code immediately without mounting every file', async ({ page }) => {
  const seed = seedReviews(Date.now())[0].review
  const review = {
    ...seed,
    phase: 'failed',
    error: 'Review stopped',
    result: undefined,
    diff: undefined,
  }
  const diff = largePatch()
  await page.route('**/api/status', (route) =>
    route.fulfill({ json: { auth: 'authenticated', username: 'operator', mode: 'local' } }),
  )
  await page.route('**/api/events**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': hello\n\n' }),
  )
  await page.route('**/api/snapshot', (route) =>
    route.fulfill({ json: { cursor: 0, reviews: [review], repositories: [], providers: [] } }),
  )
  await page.route(`**/api/reviews/${review.id}`, (route) =>
    route.fulfill({ json: { ...review, diff } }),
  )
  await page.goto(`${baseUrl}/reviews/${review.id}`)
  await page.getByRole('tab', { name: /Diff.*320/ }).click()
  const rows = page.locator('[data-line]')
  await expect(rows.first()).toBeInViewport()
  expect(await rows.count()).toBeLessThanOrEqual(300)
  const pane = page.getByRole('tabpanel', { name: /Diff/ })
  const lineHeight = await rows.first().evaluate((el) => el.getBoundingClientRect().height)
  await pane.evaluate((el, h) => {
    el.scrollTop = 495 * h
  }, lineHeight)
  await expect(page.locator('[data-path="src/module-0.ts"][data-line="500"]')).toBeInViewport()
  await expect(page.locator('[data-line="1"]')).toHaveCount(0)
  expect(await rows.count()).toBeLessThanOrEqual(300)
  await page.keyboard.press('f')
  const picker = page.getByRole('combobox', { name: 'Filter files by path' })
  await picker.fill('module-319')
  await picker.press('Enter')
  await expect(page.locator('[data-diff-current-file]')).toHaveText('src/module-319.ts')
  const lastFile = page.locator('[data-path="src/module-319.ts"][data-line="1"]')
  await expect(lastFile).toBeInViewport()
  await pane.evaluate((el) => {
    el.scrollTop -= 180
  })
  await expect(page.locator('[data-path="src/module-318.ts"][data-line="70"]')).toBeInViewport()
  await expect(lastFile).toBeInViewport()
  await pane.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await expect(page.locator('[data-path="src/module-319.ts"][data-line="70"]')).toBeInViewport()
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.getByRole('switch', { name: /wrap/i })).toBeChecked()
  await expect(page.locator('[data-diff-current-file]')).toHaveText('src/module-319.ts')
  await page.getByRole('button', { name: 'Previous file' }).click()
  await expect(page.locator('[data-diff-current-file]')).toHaveText('src/module-318.ts')
  await expect(page.getByRole('switch', { name: /wrap/i })).toBeChecked()
  await expect(page.locator('[data-path="src/module-318.ts"][data-line="1"]')).toBeInViewport()
  expect(await rows.count()).toBeLessThanOrEqual(300)
  await page.setViewportSize({ width: 320, height: 740 })
  await page.goto(`${baseUrl}/reviews/${review.id}?tab=diff&file=src%2Fmodule-202.ts&line=20`)
  const deepLink = page.locator('[data-path="src/module-202.ts"][data-line="20"]')
  await expect(deepLink).toBeInViewport()
  await expect(page.getByRole('tab', { name: 'Activity' })).toBeInViewport({ ratio: 0.99 })
  await page.getByRole('switch', { name: /wrap/i }).click()
  await expect(deepLink).toBeInViewport()
})

test('bootstrap, authenticate and synchronize provider settings across tabs', async ({
  page,
  context,
}) => {
  const headers = { origin: baseUrl }
  const api = context.request
  const url = `${baseUrl}/api`
  expect((await api.get(`${url}/snapshot`)).status()).toBe(401)
  await page.goto(baseUrl)
  await expect(page.locator('input[type="password"]').first()).toBeVisible()
  const token = (await readFile(join(directory, 'setup-token'), 'utf8')).trim()
  const password = randomBytes(24).toString('hex')
  await page.locator('input[name=token]').fill(token)
  await page.locator('input[name=username]').fill('operator')
  await page.locator('input[name=password]').fill(password)
  await page.locator('input[name=confirm]').fill(password)
  const setup = page.waitForResponse(`${url}/setup`)
  await page.getByRole('button', { name: 'Create administrator' }).click()
  expect((await setup).ok()).toBe(true)
  await expect(page.locator('input[name=token]')).toHaveCount(0)
  const events = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/events')
  await page.goto(`${baseUrl}/providers`)
  await events
  const apiKey = randomBytes(24).toString('hex')
  const provider = {
    name: 'Local test endpoint',
    model: 'offline-only',
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKey,
  }
  const response = await api.post(`${url}/providers`, { data: provider, headers })
  expect(response.ok()).toBe(true)
  expect(await response.text()).not.toContain(apiKey)
  await expect(page.getByText(provider.name, { exact: true }).first()).toBeVisible()
  expect(await (await api.get(`${url}/snapshot`)).text()).not.toContain(apiKey)
  await page.reload()
  await expect(page.getByText(provider.name, { exact: true }).first()).toBeVisible()
  // A saved provider is not called connected or broken until a test runs.
  await expect(page.getByText(/Test (passed|failed)/)).toHaveCount(0)
  await page.getByRole('button', { name: `Edit ${provider.name}` }).click()
  await expect(page.getByTestId('effective-limits')).toContainText('Window 32,768 · default')
  await page.getByRole('tab', { name: 'Model limits' }).click()
  await page.getByLabel('Context window (tokens)').fill('65,536')
  await page.getByLabel('Max output (tokens)').fill('8192')
  await expect(page.getByText('Manual', { exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: 'Save changes', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.reload()
  await page.getByRole('button', { name: `Edit ${provider.name}` }).click()
  await expect(page.getByTestId('effective-limits')).toContainText('Window 65,536 · manual')
  await page.getByRole('tab', { name: 'Model limits' }).click()
  await expect(page.getByLabel('Context window (tokens)')).toHaveValue('65536')
  await expect(page.getByLabel('Max output (tokens)')).toHaveValue('8192')
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await page.getByRole('button', { name: `More actions for ${provider.name}` }).click()
  await page.getByRole('menuitem', { name: 'Delete' }).click()
  const deletion = page.waitForResponse((r) => r.request().method() === 'DELETE')
  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  expect((await deletion).status()).toBe(200)
  await expect(page.getByRole('button', { name: `Edit ${provider.name}` })).toHaveCount(0)
  await page.goto(`${baseUrl}/settings`)
  await page.getByRole('combobox', { name: 'Theme' }).click()
  await page.getByRole('option', { name: 'Dark' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.getByRole('switch', { name: 'Inbox illustration' }).click()
  await expect(page.getByRole('switch', { name: 'Inbox illustration' })).not.toBeChecked()
  await page
    .getByRole('navigation', { name: 'Settings sections' })
    .getByRole('link', { name: 'Review limits' })
    .click()
  await expect(page).toHaveURL(/section=limits/)
  const locked = page.getByLabel('Maximum files', { exact: true })
  await expect(locked).toHaveValue('84')
  await expect(locked).not.toBeEditable()
  await expect(page.getByText('ROOK_REVIEW_MAX_FILES')).toBeVisible()
  const peer = await context.newPage()
  await peer.goto(`${baseUrl}/settings?section=limits`)
  await expect(peer.getByLabel('Maximum files', { exact: true })).toHaveValue('84')
  const limits = page.getByRole('form', { name: 'Review limits' })
  const card = await limits.locator('ul').first().boundingBox()
  const actions = await limits.locator('[data-limit-actions]').boundingBox()
  expect(actions!.y - card!.y - card!.height).toBeGreaterThanOrEqual(12)
  await expect(page.getByLabel('Maximum review time', { exact: true })).toHaveCount(0)
  await page
    .getByRole('radiogroup', { name: 'Maximum review time setting' })
    .getByText('Custom', { exact: true })
    .click()
  await page.getByLabel('Maximum review time', { exact: true }).fill('120')
  await expect(page.getByText('1 unsaved change', { exact: true })).toBeVisible()
  // Moving to another section with an unsaved change asks first.
  await page.getByRole('link', { name: 'Account' }).click()
  await expect(page.getByText('Discard unsaved limits?')).toBeVisible()
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await page.getByRole('button', { name: 'Save changes', exact: true }).click()
  await expect(page.getByText('Saved.', { exact: true })).toBeVisible()
  await expect(peer.getByLabel('Maximum review time', { exact: true })).toHaveValue('120')
  await peer.close()
  await page.getByRole('link', { name: 'Review defaults' }).click()
  await page.getByRole('combobox', { name: 'Review mode' }).click()
  await page.getByRole('option', { name: 'Automatic · Private' }).click()
  await expect
    .poll(async () => (await api.get(`${url}/repository-defaults`)).text())
    .toBe('{"mode":"private","summary":"description"}')
  expect((await api.post(`${url}/logout`, { data: {}, headers })).ok()).toBe(true)
  expect((await api.get(`${url}/snapshot`)).status()).toBe(401)
})

test('learnings fit a phone and a desktop in both color schemes', async ({ page }) => {
  const items = sampleLearnings()
  await page.route('**/api/status', (route) =>
    route.fulfill({
      json: {
        auth: 'authenticated',
        mode: 'local',
        username: 'operator',
        host: {
          provider: 'github',
          origin: 'https://github.com',
          account: '4242',
          slug: 'rook-synthetic-app',
        },
      },
    }),
  )
  await page.route('**/api/snapshot', (route) =>
    route.fulfill({
      json: {
        cursor: 0,
        providers: [],
        reviews: [],
        repositories: [
          { id: '1', fullName: 'northwind/api', installationId: 1, enabled: true, publish: true },
        ],
      },
    }),
  )
  await page.route('**/api/events**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': hello\n\n' }),
  )
  await page.route('**/api/repository-defaults', (route) =>
    route.fulfill({ json: { mode: 'manual', summary: 'description' } }),
  )
  await stubLearnings(page, items)
  await stubReviewSettings(page)
  for (const [width, height] of [
    [320, 700],
    [1280, 900],
  ] as const) {
    await page.setViewportSize({ width, height })
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme })
      await page.goto(`${baseUrl}/repositories`)
      await page.getByRole('list', { name: 'Repositories' }).getByRole('link').click()
      await page
        .getByRole('button', { name: /^Learnings for northwind\/api: 1 pending · 2 active/ })
        .click()
      await expect(page.getByRole('heading', { name: 'Learnings' })).toBeFocused()
      await expect(page.getByText('Included in 3 reviews')).toBeVisible()
      await page.getByRole('button', { name: 'Review learning from PR 42' }).click()
      await expect(page.getByRole('textbox', { name: 'Guidance' })).toBeFocused()
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true)
      await page.keyboard.press('Escape')
      await expect(page.getByRole('textbox', { name: 'Guidance' })).toBeHidden()
      await expect(page.getByRole('button', { name: 'Review learning from PR 42' })).toBeFocused()
      await page.getByRole('button', { name: 'Repository settings' }).click()
      await expect(page.getByRole('switch', { name: /Reply in review threads/ })).toBeChecked()
    }
  }
})
