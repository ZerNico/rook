import { readFileSync, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC = resolve(import.meta.dirname, '..')

const FORBIDDEN_MODULES = [
  'lib/api',
  'lib/api-client',
  'lib/api-error',
  'lib/queries',
  'lib/events',
  'lib/guards',
  'lib/use-snapshot',
  'lib/use-review',
  'router',
  '@tanstack/react-query',
  '@rook/api',
  'effect',
]
const FORBIDDEN_CALLS =
  /\b(fetch\s*\(|new\s+EventSource|XMLHttpRequest|navigator\.sendBeacon|WebSocket)/

function resolveImport(from: string, spec: string): string | undefined {
  if (!spec.startsWith('.')) {
    return undefined
  }
  const base = resolve(dirname(from), spec)
  for (const candidate of [
    `${base}.ts`,
    `${base}.tsx`,
    resolve(base, 'index.ts'),
    resolve(base, 'index.tsx'),
  ]) {
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return undefined
}

function importsOf(source: string): Array<string> {
  return [
    ...source.matchAll(
      /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"]/g,
    ),
  ].map((m) => m[1] ?? m[2])
}

describe('/demo isolation', () => {
  const entry = resolve(SRC, 'demo/demo-app.tsx')
  const seen = new Set<string>()
  const external = new Set<string>()
  const stack = [entry]
  while (stack.length) {
    const file = stack.pop()!
    if (seen.has(file)) {
      continue
    }
    seen.add(file)
    for (const spec of importsOf(readFileSync(file, 'utf8'))) {
      const next = resolveImport(file, spec)
      if (next) {
        stack.push(next)
      } else if (!spec.startsWith('.')) {
        external.add(spec)
      }
    }
  }
  const files = [...seen].map((f) => f.slice(SRC.length + 1))

  it('only reaches UI, formatting and demo modules', () => {
    for (const bad of FORBIDDEN_MODULES) {
      expect(
        files.filter((f) => f.replace(/\.tsx?$/, '') === bad),
        `reaches ${bad}`,
      ).toEqual([])
      expect(
        [...external].filter((spec) => spec === bad || spec.startsWith(`${bad}/`)),
        `imports ${bad}`,
      ).toEqual([])
    }
    expect(files.length).toBeGreaterThan(10)
  })

  it('contains no network primitives in any reachable module', () => {
    for (const file of seen) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(FORBIDDEN_CALLS)
    }
  })
})
