import type { ReviewResult } from './index'

type Walkthrough = ReviewResult['walkthrough']

export interface ChangeGroup {
  label: string
  files: Walkthrough
  highlights: Array<string>
  extraDescriptions: number
}

// A path-derived label is a fallback, not an assertion about what a change does.
function area(path: string) {
  const [root, child, ...rest] = path.split('/')
  if (!child) {
    return 'Repository root'
  }
  if (rest.length && ['apps', 'packages', 'services', 'src', 'libs'].includes(root)) {
    return `${root}/${child}/`
  }
  return `${root}/`
}

/** Group reviewed files, never all changed files. Callers must escape text for their renderer. */
export function groupWalkthrough(entries: Walkthrough): Array<ChangeGroup> {
  const unique = new Map(entries.map((entry) => [entry.path, entry]))
  const areas = new Map<string, Walkthrough>()
  for (const entry of unique.values()) {
    const label = unique.size <= 6 ? entry.path : area(entry.path)
    const list = areas.get(label)
    if (list) {
      list.push(entry)
    } else {
      areas.set(label, [entry])
    }
  }

  const groups = [...areas].toSorted((a, b) => b[1].length - a[1].length)
  // Retain every file for drill-down, but keep the collapsed overview short.
  if (groups.length > 10) {
    const overflow = groups.splice(9)
    groups.push(['Other changes', overflow.flatMap(([, files]) => files)])
  }
  return groups.map(([label, files]) => {
    const counts = new Map<string, number>()
    for (const { description } of files) {
      const text = description.trim().replaceAll(/\s+/gu, ' ')
      if (text) {
        counts.set(text, (counts.get(text) ?? 0) + 1)
      }
    }
    const highlights = [...counts]
      .toSorted((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([text]) => text)
    return { label, files, highlights, extraDescriptions: counts.size - highlights.length }
  })
}
