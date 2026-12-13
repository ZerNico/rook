import { describe, expect, it } from 'vitest'
import { groupWalkthrough } from './walkthrough'

describe('review walkthrough', () => {
  it('keeps individual paths for small reviews, even with no findings', () => {
    const file = { path: 'src/ui/editor.ts', description: 'Preserve the current selection.' }
    expect(groupWalkthrough([file, file])).toEqual([
      { label: file.path, files: [file], highlights: [file.description], extraDescriptions: 0 },
    ])
    expect(groupWalkthrough([])).toEqual([])
  })

  it('groups a 320-file migration by app and highlights repeated changes once', () => {
    const entries = Array.from({ length: 320 }, (_, i) => ({
      path: `apps/${['client', 'game', 'site'][i % 3]}/src/component-${i}.tsx`,
      description: i === 0 ? 'Change loading boundaries' : 'Update imports',
    }))
    const groups = groupWalkthrough(entries)
    expect(groups.map((g) => g.label)).toEqual(['apps/client/', 'apps/game/', 'apps/site/'])
    expect(groups[0].highlights).toEqual(['Update imports', 'Change loading boundaries'])
    expect(groups.flatMap((g) => g.files)).toHaveLength(320)
  })

  it('limits the overview but never drops files from the expanded groups', () => {
    const files = Array.from({ length: 19 }, (_, i) => ({
      path: `services/${i}/index.ts`,
      description: `Update ${i}`,
    }))
    const groups = groupWalkthrough(files)
    expect(groups).toHaveLength(10)
    expect(groups.at(-1)).toMatchObject({ label: 'Other changes', extraDescriptions: 7 })
    expect(groups.flatMap((group) => group.files)).toEqual(files)
  })
})
