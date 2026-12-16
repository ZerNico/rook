import { describe, expect, it } from 'vitest'
import { mergeNotes, noteText, parseNotes, renderNotes } from './release-notes'
import type { NoteKind, ReleaseNote } from './release-notes'

const note = (kind: NoteKind, text: string): ReleaseNote => ({ kind, text })
const many = (kind: NoteKind, n: number) =>
  Array.from({ length: n }, (_, i) => note(kind, `Change number ${i} in ${kind} area`))

describe('release notes', () => {
  it('renders groups in the fixed order and omits empty groups', () => {
    const notes = mergeNotes([
      note('chore', 'Node base image is now pulled from the public ECR mirror'),
      note('tests', 'Covers retries.'),
      note('fix', 'Browsers no longer download a GeoIP database on proxied launches.'),
      note('feature', 'Adds an export button.'),
    ])
    expect(renderNotes(notes)).toBe(
      [
        '* **New Features**',
        '  * Adds an export button.',
        '',
        '* **Bug Fixes**',
        '  * Browsers no longer download a GeoIP database on proxied launches.',
        '',
        '* **Tests**',
        '  * Covers retries.',
        '',
        '* **Chores**',
        '  * Node base image is now pulled from the public ECR mirror.',
      ].join('\n'),
    )
    expect(renderNotes([])).toBe('')
  })

  it('normalizes each line and drops empty and unknown entries', () => {
    expect(noteText('  - adds   a\nflag ')).toBe('Adds a flag.')
    expect(noteText('Done!')).toBe('Done!')
    expect(noteText(' ')).toBe('')
    expect(noteText('x'.repeat(300))).toHaveLength(200)
    expect(
      mergeNotes([
        note('fix', '  '),
        // An older or malformed answer can carry a kind Rook no longer knows.
        Object.assign(note('feature', 'Faster.'), { kind: 'improvement' }),
        note('docs', 'Explains setup.'),
      ]),
    ).toEqual([note('docs', 'Explains setup.')])
  })

  it('prefers the first source, interleaves the rest and removes near duplicates', () => {
    const merged = mergeNotes(
      [note('fix', 'Retries stop after three attempts.')],
      [
        [
          note('fix', 'retries stop after three attempts'),
          note('feature', 'Adds a dark theme to the settings page.'),
        ],
        [
          note('feature', 'Adds the dark theme to settings page.'),
          note('chore', 'Updates the lockfile.'),
        ],
      ],
    )
    // Round robin: the second part's first note comes before the first part's second note.
    expect(merged).toEqual([
      note('feature', 'Adds the dark theme to settings page.'),
      note('fix', 'Retries stop after three attempts.'),
      note('chore', 'Updates the lockfile.'),
    ])
  })

  it('caps notes per group and in total', () => {
    const perGroup = mergeNotes(many('fix', 9))
    expect(perGroup).toHaveLength(5)
    const total = mergeNotes(
      [],
      [many('feature', 4), many('fix', 4), many('chore', 4), many('docs', 4)],
    )
    expect(total).toHaveLength(12)
    // Interleaving gives every source a share before any one fills the list.
    expect(new Set(total.map((n) => n.kind)).size).toBe(4)
  })

  it('parses its own rendering back, with text around it', () => {
    const notes = [note('feature', 'Adds export.'), note('chore', 'Bumps Node.')]
    const text = `Updated areas:\n\n${renderNotes(notes)}\n\nThis review is incomplete. Some files were not reviewed.`
    expect(parseNotes(text)).toEqual({
      notes,
      before: 'Updated areas:',
      after: 'This review is incomplete. Some files were not reviewed.',
    })
    expect(parseNotes('A prose summary.\n\n* a list')).toBeUndefined()
    expect(parseNotes('* **Something Else**\n  * x')).toBeUndefined()
  })
})
