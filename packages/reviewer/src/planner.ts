// Hierarchical splitting of an admitted change into inventory-sized review groups. Pure: no I/O,
// no model. Every change line (added or deleted) lands in exactly one group and keeps its original
// old/new coordinates; context lines are only a courtesy and may be trimmed. Split order is
// whole files (small ones share a group), whole hunks, symbol boundaries, then whole-line windows.
// A piece that cannot fit even alone is isolated in a group marked `oversized`.
import { CLIPPED, renderFile, renderInventory } from './diff'
import type { DiffLine, FileDiff, Hunk } from './diff'

export interface ReviewGroup {
  /**
   * Files (or slices of files) in input order. A file that was not split is the original object.
   * A slice keeps the original path, status and absolute line numbers; its `bytes` is the size of
   * its rendered, unnumbered section.
   */
  files: Array<FileDiff>
  /** `renderInventory(files, [])`, numbered from 1 within this group. */
  inventory: string
  /** Added plus deleted lines in this group. */
  changedLines: number
  /** UTF-8 size of `inventory`. */
  bytes: number
  /** `bytes` exceeds the limit: an unsplittable piece (one line, or a file header) isolated alone. */
  oversized: boolean
}

/** One placeable piece: a whole file or a slice of one. `cost` is its rendered size as entry 1. */
interface Unit {
  file: FileDiff
  cost: number
  changed: number
  forced: boolean
  origin: number
  slice: boolean
}

interface Part {
  hunk: Hunk
  cost: number
  changed: number
  forced: boolean
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/s
const DECLARATION =
  /^(?:export\s+)?(?:default\s+)?(?:(?:async|public|private|protected|static|pub|abstract)\s+)*(?:function|class|interface|type|enum|namespace|module|struct|impl|trait|fn|func|fun|def|const|let|var)\b/

const utf8 = (text: string) => Buffer.byteLength(text)
const digits = (n: number) => String(n).length
const EMPTY_FILE = 1 + utf8('(no content changes)')

/** Size of one rendered line, without its newline. Mirrors `renderFile`. */
const lineBytes = (line: DiffLine) => {
  const text = utf8(line.text) + (line.clipped ? utf8(CLIPPED) : 0)
  return line.kind === 'del' ? 8 + text : Math.max(5, String(line.newLine).length) + 3 + text
}

const isChange = (line: DiffLine) => line.kind !== 'context'

/** The title line of a file without its hunks, as entry 1. */
const headBytes = (file: FileDiff) => utf8(renderFile({ ...file, hunks: [] }, 1)) - EMPTY_FILE

const measureHunk = (hunk: Hunk) => {
  let cost = 1 + utf8(hunk.header)
  let changed = 0
  for (const line of hunk.lines) {
    cost += 1 + lineBytes(line)
    if (isChange(line)) {
      changed++
    }
  }
  return { cost, changed }
}

const isBoundary = (lines: ReadonlyArray<DiffLine>, at: number) => {
  const next = lines[at]
  const prev = lines[at - 1]
  if (next === undefined || prev === undefined) {
    return false
  }
  return (
    DECLARATION.test(next.text) ||
    (prev.text.trim() === '' && !prev.clipped) ||
    /^\}[;,)]*$/.test(prev.text)
  )
}

/**
 * Split one hunk into line ranges that each fit `room` (hunk header included). Each range contains
 * a change line; the ranges cover all change lines once and keep their coordinates. Work is linear
 * in the number of lines: every window is scanned a bounded number of times.
 */
const splitHunk = (hunk: Hunk, room: number): Array<Part> => {
  const { lines } = hunk
  const n = lines.length
  const found = HUNK_HEADER.exec(hunk.header)
  const suffix = found?.[5] ?? ''
  const fixed = 4 + 1 + 2 + 1 + 3 + utf8(suffix)

  // Coordinates the next old/new line would take, before each line (git: a zero count points one back).
  const oldBefore = Array.from<number>({ length: n + 1 })
  const newBefore = Array.from<number>({ length: n + 1 })
  const firstOld = lines.find((l) => l.kind !== 'add')?.oldLine
  const firstNew = lines.find((l) => l.kind !== 'del')?.newLine
  let oldNext = found ? Number(found[1]) + (found[2] === '0' ? 1 : 0) : (firstOld ?? 1)
  let newNext = found ? Number(found[3]) + (found[4] === '0' ? 1 : 0) : (firstNew ?? 1)
  const oldCount = Array.from<number>({ length: n + 1 })
  const newCount = Array.from<number>({ length: n + 1 })
  const sum = Array.from<number>({ length: n + 1 })
  const changes = Array.from<number>({ length: n + 1 })
  const nextChange = Array.from<number>({ length: n + 1 })
  oldCount[0] = 0
  newCount[0] = 0
  sum[0] = 0
  changes[0] = 0
  for (let i = 0; i < n; i++) {
    const line = lines[i]
    oldBefore[i] = line.kind === 'add' ? oldNext : (line.oldLine ?? oldNext)
    newBefore[i] = line.kind === 'del' ? newNext : (line.newLine ?? newNext)
    if (line.kind !== 'add') {
      oldNext = oldBefore[i] + 1
    }
    if (line.kind !== 'del') {
      newNext = newBefore[i] + 1
    }
    oldCount[i + 1] = oldCount[i] + (line.kind === 'add' ? 0 : 1)
    newCount[i + 1] = newCount[i] + (line.kind === 'del' ? 0 : 1)
    sum[i + 1] = sum[i] + 1 + lineBytes(line)
    changes[i + 1] = changes[i] + (isChange(line) ? 1 : 0)
  }
  oldBefore[n] = oldNext
  newBefore[n] = newNext
  nextChange[n] = n
  for (let i = n - 1; i >= 0; i--) {
    nextChange[i] = isChange(lines[i]) ? i : nextChange[i + 1]
  }
  let lastChange = -1
  for (let i = n - 1; i >= 0 && lastChange < 0; i--) {
    lastChange = isChange(lines[i]) ? i : -1
  }

  const starts = (s: number, e: number) => {
    const oc = oldCount[e] - oldCount[s]
    const nc = newCount[e] - newCount[s]
    return {
      oc,
      nc,
      os: oc > 0 ? oldBefore[s] : Math.max(0, oldBefore[s] - 1),
      ns: nc > 0 ? newBefore[s] : Math.max(0, newBefore[s] - 1),
    }
  }
  const cost = (s: number, e: number) => {
    const { oc, nc, os, ns } = starts(s, e)
    return 1 + fixed + digits(os) + digits(oc) + digits(ns) + digits(nc) + sum[e] - sum[s]
  }
  /** Largest `e` such that the range [s, e) fits. The cost never shrinks as the range grows. */
  const reach = (s: number) => {
    let e = s
    while (e < n && cost(s, e + 1) <= room) {
      e++
    }
    return e
  }
  const make = (s: number, e: number, forced: boolean): Part => {
    const { oc, nc, os, ns } = starts(s, e)
    return {
      hunk: { header: `@@ -${os},${oc} +${ns},${nc} @@${suffix}`, lines: lines.slice(s, e) },
      cost: cost(s, e),
      changed: changes[e] - changes[s],
      forced,
    }
  }

  const parts: Array<Part> = []
  let s = 0
  while (nextChange[s] < n) {
    const first = nextChange[s]
    const e = reach(s)
    if (e <= first) {
      if (first > s) {
        // Leading context does not fit with the first change: drop the context, not the change.
        s = first
      } else {
        parts.push(make(s, s + 1, true))
        s++
      }
      continue
    }
    if (e >= n || e > lastChange) {
      parts.push(make(s, e, false))
      break
    }
    let cut = e
    for (let c = e; c >= Math.max(first + 1, s + Math.ceil((e - s) / 2)); c--) {
      if (isBoundary(lines, c)) {
        cut = c
        break
      }
    }
    parts.push(make(s, cut, false))
    s = cut
  }
  return parts
}

const sliceOf = (file: FileDiff, hunks: Array<Hunk>, cost: number): FileDiff => {
  const added = new Set<number>()
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.kind === 'add' && line.newLine !== undefined) {
        added.add(line.newLine)
      }
    }
  }
  return {
    path: file.path,
    ...(file.oldPath === undefined ? null : { oldPath: file.oldPath }),
    status: file.status,
    hunks,
    added,
    bytes: cost,
  }
}

const planFile = (file: FileDiff, origin: number, limit: number, units: Array<Unit>) => {
  const head = headBytes(file)
  const whole = (cost: number, changed: number, forced: boolean) =>
    units.push({ file, cost, changed, forced, origin, slice: false })
  if (file.hunks.length === 0) {
    whole(head + EMPTY_FILE, 0, head + EMPTY_FILE > limit)
    return
  }
  const measured = file.hunks.map(measureHunk)
  let total = head
  let changed = 0
  for (const m of measured) {
    total += m.cost
    changed += m.changed
  }
  if (total <= limit || head > limit) {
    // A header that never fits cannot be helped by splitting; keep the file as one isolated group.
    whole(total, changed, total > limit)
    return
  }

  const start = units.length
  const emit = (hunks: Array<Hunk>, cost: number, count: number, forced: boolean) =>
    units.push({
      file: sliceOf(file, hunks, cost),
      cost,
      changed: count,
      forced,
      origin,
      slice: true,
    })
  let current: Array<Hunk> = []
  let currentCost = head
  let currentChanged = 0
  const flush = () => {
    if (current.length > 0) {
      emit(current, currentCost, currentChanged, false)
      current = []
      currentCost = head
      currentChanged = 0
    }
  }
  for (const [i, hunk] of file.hunks.entries()) {
    const m = measured[i]
    if (head + m.cost <= limit) {
      if (currentCost + m.cost > limit) {
        flush()
      }
      current.push(hunk)
      currentCost += m.cost
      currentChanged += m.changed
      continue
    }
    flush()
    const parts = splitHunk(hunk, limit - head)
    for (const [j, part] of parts.entries()) {
      if (part.forced || j < parts.length - 1) {
        emit([part.hunk], head + part.cost, part.changed, part.forced)
      } else {
        // The last range may share its slice with following hunks.
        current = [part.hunk]
        currentCost = head + part.cost
        currentChanged = part.changed
      }
    }
  }
  flush()
  if (units.length === start) {
    // Only context-only hunks that never fit: keep the file visible without them.
    emit([], head + EMPTY_FILE, 0, head + EMPTY_FILE > limit)
  }
}

/**
 * Plan review groups whose numbered inventory (`renderInventory(files, [])`) is at most `maxBytes`
 * UTF-8 bytes, except for explicitly `oversized` groups. Groups can be planned again with a smaller
 * limit: slices carry absolute coordinates and recomputed hunk headers.
 */
export function planGroups(
  files: ReadonlyArray<FileDiff>,
  maxBytes: number,
  maxEntries = Infinity,
): Array<ReviewGroup> {
  const limit = Number.isNaN(maxBytes) ? 0 : Math.floor(maxBytes)
  const units: Array<Unit> = []
  for (const [origin, file] of files.entries()) {
    planFile(file, origin, limit, units)
  }

  const groups: Array<ReviewGroup> = []
  const build = (members: ReadonlyArray<Unit>) => {
    const list = members.map((u) => u.file)
    const inventory = renderInventory(list, [])
    const bytes = utf8(inventory)
    groups.push({
      files: list,
      inventory,
      changedLines: members.reduce((n, u) => n + u.changed, 0),
      bytes,
      oversized: bytes > limit,
    })
  }
  let current: Array<Unit> = []
  let currentBytes = 0
  const close = () => {
    if (current.length > 0) {
      build(current)
    }
    current = []
    currentBytes = 0
  }
  for (const unit of units) {
    if (unit.forced) {
      close()
      build([unit])
      continue
    }
    const joined = currentBytes + 2 + unit.cost + digits(current.length + 1) - 1
    const sameFile = unit.slice && current.at(-1)?.origin === unit.origin
    if (current.length > 0 && (sameFile || joined > limit || current.length >= maxEntries)) {
      close()
    }
    currentBytes = current.length === 0 ? unit.cost : joined
    current.push(unit)
  }
  close()
  return groups
}

/** If even a single pass won't fit the investigation budget, avoid spending it
 * all on the first package in Git order. Keep the existing groups and absolute
 * anchors intact, and visit one group per area per pass, largest areas first.
 * Directory prefixes are a scheduling heuristic, never an access decision. */
export function spreadGroups<T extends ReviewGroup>(groups: ReadonlyArray<T>): Array<T> {
  const areas = new Map<string, { weight: number; groups: Array<T> }>()
  for (const group of groups) {
    const sizes = new Map<string, number>()
    for (const file of group.files) {
      const area = file.path.split('/').slice(0, -1).slice(0, 2).join('/')
      sizes.set(area, (sizes.get(area) ?? 0) + file.bytes)
    }
    // A group crossing a directory boundary belongs to its largest contributor.
    const key = [...sizes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ''
    const area = areas.get(key) ?? { weight: 0, groups: [] }
    area.weight += group.changedLines
    area.groups.push(group)
    areas.set(key, area)
  }
  const order = [...areas.values()].sort((a, b) => b.weight - a.weight)
  const out: Array<T> = []
  for (let i = 0; out.length < groups.length; i++) {
    for (const area of order) {
      const group = area.groups[i]
      if (group) {
        out.push(group)
      }
    }
  }
  return out
}
