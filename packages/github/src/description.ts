import { timingSafeEqual } from 'node:crypto'
import { IneligibleError } from './errors'

export type SignDescription = (input: string) => string
const END = '<!-- /rook:description:v1 -->'
const marker = /<!--\s*\/?rook:description\b/gi
const block =
  /^<!-- rook:description:v1 ([0-9a-f]{64}) -->\r?\n([\s\S]*?)\r?\n<!-- \/rook:description:v1 -->$/m

/** Never treat a marker in untrusted PR text as proof of ownership. Authenticate
 * the old section, scoped to this PR, before replacing exactly that range. */
export function updateDescription(
  body: string,
  summary: string,
  repositoryId: number,
  number: number,
  sign: SignDescription,
  placeholders: ReadonlyArray<string> = [],
): string {
  return placeDescription(body, summary, repositoryId, number, sign, { placeholders }) ?? body
}

/**
 * Like `updateDescription`, but with `onlyAtPlaceholder` a description without the signed section
 * or a placeholder is left alone (undefined).
 */
export function placeDescription(
  body: string,
  summary: string,
  repositoryId: number,
  number: number,
  sign: SignDescription,
  options: { placeholders?: ReadonlyArray<string>; onlyAtPlaceholder?: boolean } = {},
): string | undefined {
  const mac = (text: string) =>
    sign(JSON.stringify([repositoryId, number, text.replaceAll('\r\n', '\n')]))
  const newline = body.includes('\r\n') ? '\r\n' : '\n'
  const section = [`<!-- rook:description:v1 ${mac(summary)} -->`, summary, END].join(newline)
  const markers = body.match(marker)
  let next: string
  const at = markers ? -1 : placeholderLine(body, options.placeholders ?? [])
  if (!markers && at >= 0) {
    // Replace the author's placeholder line once. Later runs find the signed section instead.
    const lines = body.split(/\r?\n/)
    next = [...lines.slice(0, at), section, ...lines.slice(at + 1)].join(newline)
  } else if (!markers && options.onlyAtPlaceholder) {
    return undefined
  } else if (!markers) {
    const gap =
      !body || body.endsWith(newline + newline)
        ? ''
        : body.endsWith(newline)
          ? newline
          : newline + newline
    next = body + gap + section
  } else {
    const match = block.exec(body)
    if (
      markers.length !== 2 ||
      !match ||
      !timingSafeEqual(Buffer.from(match[1]), Buffer.from(mac(match[2])))
    ) {
      throw new IneligibleError(
        'The Rook section was edited or its markers are invalid. Remove the section or turn off PR description updates before publishing.',
      )
    }
    next = body.slice(0, match.index) + section + body.slice(match.index + match[0].length)
  }
  if (next.length > 65_536) {
    throw new IneligibleError(
      'There is not enough room for the summary in the pull request description.',
    )
  }
  return next
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/

/**
 * The first line that holds only a placeholder, outside fenced or indented code and inline code.
 * Matching ignores case and surrounding spaces, nothing else.
 */
export function placeholderLine(body: string, placeholders: ReadonlyArray<string>): number {
  const wanted = new Set(placeholders.flatMap((p) => (p.trim() ? [p.trim().toLowerCase()] : [])))
  if (!wanted.size) {
    return -1
  }
  let fence: string | undefined
  const lines = body.split(/\r?\n/)
  for (const [index, line] of lines.entries()) {
    const open = FENCE.exec(line)
    if (fence) {
      if (open && open[1][0] === fence[0] && open[1].length >= fence.length) {
        fence = undefined
      }
      continue
    }
    if (open) {
      fence = open[1]
      continue
    }
    if (/^(?: {4}|\t)/.test(line)) {
      continue
    }
    if (wanted.has(line.trim().toLowerCase())) {
      return index
    }
  }
  return -1
}
