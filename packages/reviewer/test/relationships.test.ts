import { describe, expect, it } from 'vitest'
import { toFileDiff } from '../src/diff'
import { planGroups } from '../src/planner'
import {
  importLinks,
  linkedOutline,
  planRelated,
  relationshipHints,
  sharedLinks,
} from '../src/relationships'

function file(path: string, line = 'export const x = 1') {
  const parsed = toFileDiff(
    { path, status: 'modified', oldMode: '100644', newMode: '100644' },
    `@@ -1 +1 @@\n-previous\n+${line}\n`,
  )
  if ('binary' in parsed) {
    throw new Error('test fixture must be text')
  }
  return parsed
}

describe('review locality', () => {
  it('resolves direct imports, source-root hints and reexports only inside the eligible manifest', () => {
    const files = [
      file(
        'apps/site/src/page.tsx',
        `import {x} from './util.js'; import '~/views'; export {x} from '@/util'; import 'outside'; require('../secret')`,
      ),
      file('apps/site/src/util.ts'),
      file('apps/site/src/views/index.tsx'),
      file('apps/other/src/views/index.ts'),
      file('apps/site/src/private.ts'),
    ]
    const links = importLinks(files)
    expect(links.edges).toEqual([
      [0, 1],
      [0, 2],
    ])
    const third = relationshipHints(links, [files[2]], 512)
    expect(third).toContain('"apps/site/src/page.tsx" imports "apps/site/src/views/index.tsx"')
    expect(third).not.toContain('other/')
    expect(relationshipHints(links, [files[0]], 512)).toContain('src/util.ts')
    expect(relationshipHints(links, files, 512)).toBe('')
  })
  it('keeps unresolved, removed, ambiguous and out-of-scope edges out of prompts', () => {
    const files = [
      file('a.ts', `import './c'; import './missing'; import '../../b'; import './a'`),
      file('b.ts'),
      file('c.ts'),
      file('c.js'),
    ]
    files[0].hunks[0].lines[0].text = "import './b'"
    expect(
      importLinks(files, files, [
        [0, 99],
        [-1, 0],
        [1, 1],
      ]).edges,
    ).toEqual([])
  })
  it('packs distant callers together without spending an extra group or changing anchors', () => {
    const files = [
      file('a.ts', `import './x'`),
      file('b.ts', `import './y'`),
      file('x.ts'),
      file('y.ts'),
    ]
    const links = importLinks(files)
    const before = planGroups(files, 3000, 2)
    const after = planRelated(files, 3000, 2, links)
    expect(sharedLinks(before, links)).toBe(0)
    expect(sharedLinks(after, links)).toBe(2)
    expect(after).toHaveLength(2)
    expect(
      after
        .flatMap((g) => g.files)
        .map((f) => f.path)
        .sort(),
    ).toEqual(files.map((f) => f.path))
    expect(after.flatMap((g) => g.files).every((f) => f.added.has(1))).toBe(true)
  })
  it('retains the original plan on ties and stays inside the outline budget with Unicode paths', () => {
    const files = [file('src/a.ts', `import './動作'`), file('src/動作.ts'), file('src/c.ts')]
    const links = importLinks(files)
    expect(planRelated(files, 3000, 2, links)).toEqual(planGroups(files, 3000, 2))
    const outline = '- src/動作.ts\n'.repeat(65)
    const related = linkedOutline(links, [files[0]], outline)
    expect(related).toContain('Potential imports')
    expect(Buffer.byteLength(related)).toBeLessThanOrEqual(Buffer.byteLength(outline))
    expect(linkedOutline(links, [files[0]], 'short')).toBe('short')
  })
})
