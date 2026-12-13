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
): string {
  const mac = (text: string) =>
    sign(JSON.stringify([repositoryId, number, text.replaceAll('\r\n', '\n')]))
  const newline = body.includes('\r\n') ? '\r\n' : '\n'
  const section = [`<!-- rook:description:v1 ${mac(summary)} -->`, summary, END].join(newline)
  const markers = body.match(marker)
  let next: string
  if (!markers) {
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
