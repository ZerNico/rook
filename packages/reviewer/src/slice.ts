// A slice of one changed file: the part of its diff inside a head line range. Pure, no I/O.
// Used by the manual slice benchmark to put one hunk in front of the investigator.
import type { DiffLine, FileDiff, Hunk } from './diff'

const HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/s

/**
 * The lines of one hunk that sit inside `start..end` at the head, with a header recomputed for
 * them. A deleted line sits at the head line that follows it. Undefined when no changed line is
 * left, so a range of context alone is never presented as a change.
 */
const sliceHunk = (hunk: Hunk, start: number, end: number): Hunk | undefined => {
  const found = HEADER.exec(hunk.header)
  let oldNext = found ? Number(found[1]) + (found[2] === '0' ? 1 : 0) : 1
  let newNext = found ? Number(found[3]) + (found[4] === '0' ? 1 : 0) : 1
  const kept: Array<DiffLine> = []
  let first: { old: number; new: number } | undefined
  let oldCount = 0
  let newCount = 0
  let changed = false
  for (const line of hunk.lines) {
    const oldAt = line.kind === 'add' ? oldNext : (line.oldLine ?? oldNext)
    const newAt = line.kind === 'del' ? newNext : (line.newLine ?? newNext)
    if (newAt >= start && newAt <= end) {
      first ??= { old: oldAt, new: newAt }
      kept.push(line)
      oldCount += line.kind === 'add' ? 0 : 1
      newCount += line.kind === 'del' ? 0 : 1
      changed ||= line.kind !== 'context'
    }
    oldNext = line.kind === 'add' ? oldAt : oldAt + 1
    newNext = line.kind === 'del' ? newAt : newAt + 1
  }
  if (!first || !changed) {
    return undefined
  }
  // Git: a side with no lines points at the line before.
  const oldStart = oldCount > 0 ? first.old : Math.max(0, first.old - 1)
  const newStart = newCount > 0 ? first.new : Math.max(0, first.new - 1)
  return {
    header: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${found?.[5] ?? ''}`,
    lines: kept,
  }
}

/**
 * The part of a changed file inside the head lines `start..end`, with the original path, status
 * and absolute line numbers. Undefined when the range holds no changed line of the file.
 */
export const sliceFile = (file: FileDiff, start: number, end: number): FileDiff | undefined => {
  const hunks = file.hunks.flatMap((h) => sliceHunk(h, start, end) ?? [])
  if (hunks.length === 0) {
    return undefined
  }
  const added = new Set<number>()
  let bytes = 0
  for (const hunk of hunks) {
    bytes += Buffer.byteLength(hunk.header) + 1
    for (const line of hunk.lines) {
      bytes += Buffer.byteLength(line.text) + 2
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
    bytes,
  }
}
