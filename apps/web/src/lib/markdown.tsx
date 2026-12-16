import { Fragment } from 'react'
import type { ReactNode } from 'react'
import { cn } from './utils'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../components/ui/collapsible'
import { ChevronRightIcon } from 'lucide-react'

/**
 * A deliberately small Markdown renderer for model output and the GitHub preview.
 * It builds React elements only: no raw HTML, no remote media, no unsolicited mentions.
 * `<details>/<summary>` is understood because GitHub summaries use it for the walkthrough.
 */

export type Block =
  | { type: 'p'; text: string }
  | { type: 'h'; level: number; text: string }
  | { type: 'code'; lang: string; text: string }
  | { type: 'ul' | 'ol'; items: Array<ListItem> }
  | { type: 'quote'; text: string }
  | { type: 'hr' }
  | { type: 'details'; summary: string; body: Array<Block>; open: boolean }
  | { type: 'walkthrough'; rows: Array<[string, string]> }
  | { type: 'footer'; text: string }

/** A list item with at most one level of plain bullets below it. */
export interface ListItem {
  text: string
  children: Array<string>
}

const indentOf = (line: string) => line.length - line.trimStart().length

const FENCE = /^\s*(```+|~~~+)\s*([\w+-]*)\s*$/

export function parseBlocks(src: string): Array<Block> {
  // HTML comments (Rook's stable markers) are invisible on GitHub; hide them here too.
  const lines = src.replaceAll(/<!--[\s\S]*?-->/g, '').split('\n')
  return parseLines(lines)
}

const isBlank = (l: string) => l.trim() === ''

// Only parse the table shape emitted by the GitHub adapter. Everything else
// stays plain text; content inside a cell never becomes raw HTML.
function changeRow(line: string): [string, string] | undefined {
  if (!line.startsWith('| ') || !line.endsWith(' |')) {
    return undefined
  }
  const cells = line.slice(2, -2).split(' | ')
  if (cells.length !== 2) {
    return undefined
  }
  return [cells[0].replaceAll(String.raw`\|`, '|'), cells[1].replaceAll(String.raw`\|`, '|')]
}

function parseLines(lines: Array<string>, nesting = 0): Array<Block> {
  const blocks: Array<Block> = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (isBlank(line)) {
      i += 1
      continue
    }
    const fence = FENCE.exec(line)
    if (fence) {
      const marker = fence[1]
      const body: Array<string> = []
      i += 1
      while (i < lines.length && !lines[i].trim().startsWith(marker)) {
        body.push(lines[i])
        i += 1
      }
      i += 1
      blocks.push({ type: 'code', lang: fence[2] ?? '', text: body.join('\n') })
      continue
    }
    if (line === '| Area | Changes |' && lines[i + 1] === '| --- | --- |') {
      i += 2
      const rows: Array<[string, string]> = []
      while (i < lines.length) {
        const row = changeRow(lines[i])
        if (!row) {
          break
        }
        rows.push(row)
        i += 1
      }
      blocks.push({ type: 'walkthrough', rows })
      continue
    }
    if (line.startsWith('<sub>') && line.endsWith('</sub>')) {
      blocks.push({ type: 'footer', text: line.slice(5, -6) })
      i += 1
      continue
    }
    if (nesting < 8 && /^\s*<details[^>]*>\s*$/i.test(line)) {
      let depth = 1
      const inner: Array<string> = []
      i += 1
      while (i < lines.length) {
        const l = lines[i]
        if (/^\s*<details[^>]*>\s*$/i.test(l)) {
          depth += 1
        }
        if (/^\s*<\/details>\s*$/i.test(l)) {
          depth -= 1
          if (depth === 0) {
            break
          }
        }
        inner.push(l)
        i += 1
      }
      i += 1
      let summary = 'Details'
      let rest = inner
      const sIdx = inner.findIndex((l) => /<summary>/i.test(l))
      if (sIdx >= 0) {
        let sEnd = sIdx
        while (sEnd < inner.length && !/<\/summary>/i.test(inner[sEnd])) {
          sEnd += 1
        }
        const joined = inner.slice(sIdx, sEnd + 1).join(' ')
        summary =
          joined
            .replaceAll(/<\/?summary>/gi, '')
            .replaceAll(/<\/?[a-z][^>]*>/gi, '')
            .trim() || 'Details'
        rest = [...inner.slice(0, sIdx), ...inner.slice(sEnd + 1)]
      }
      blocks.push({
        type: 'details',
        summary,
        body: parseLines(rest, nesting + 1),
        open: line.trim() === '<details open>',
      })
      continue
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      blocks.push({
        type: 'h',
        level: heading[1].length,
        text: heading[2].replace(/\s+#+\s*$/, ''),
      })
      i += 1
      continue
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ type: 'hr' })
      i += 1
      continue
    }
    if (/^\s*>/.test(line)) {
      const quote: Array<string> = []
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        quote.push(lines[i].replace(/^\s*>\s?/, ''))
        i += 1
      }
      blocks.push({ type: 'quote', text: quote.join('\n') })
      continue
    }
    const ul = /^\s*[-*+]\s+(.*)$/.exec(line)
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line)
    if (ul || ol) {
      const type = ul ? 'ul' : 'ol'
      const re = ul ? /^(\s*)[-*+]\s+(.*)$/ : /^(\s*)\d+[.)]\s+(.*)$/
      const base = indentOf(line)
      const items: Array<ListItem> = []
      while (i < lines.length) {
        const m = re.exec(lines[i])
        const nested = /^(\s*)[-*+]\s+(.*)$/.exec(lines[i])
        if (m && m[1].length <= base + 1) {
          items.push({ text: m[2], children: [] })
          i += 1
        } else if (nested && nested[1].length >= base + 2 && items.length) {
          // One level of bullets under an item, as in Rook's grouped release notes.
          items.at(-1)?.children.push(nested[2])
          i += 1
        } else if (/^\s{2,}\S/.test(lines[i]) && items.length) {
          const last = items.at(-1)
          if (last?.children.length) {
            last.children[last.children.length - 1] += ` ${lines[i].trim()}`
          } else if (last) {
            last.text += ` ${lines[i].trim()}`
          }
          i += 1
        } else if (isBlank(lines[i]) && items.length) {
          // A blank line between items keeps one (loose) list, like GitHub.
          let next = i
          while (next < lines.length && isBlank(lines[next])) {
            next += 1
          }
          const after = next < lines.length ? re.exec(lines[next]) : null
          if (!after || after[1].length > base + 1) {
            break
          }
          i = next
        } else {
          break
        }
      }
      blocks.push({ type, items })
      continue
    }
    const para: Array<string> = [line]
    i += 1
    while (
      i < lines.length &&
      !isBlank(lines[i]) &&
      !FENCE.test(lines[i]) &&
      !/^(#{1,6}\s|\s*>|\s*[-*+]\s|\s*\d+[.)]\s|\s*<details)/.test(lines[i])
    ) {
      para.push(lines[i])
      i += 1
    }
    blocks.push({ type: 'p', text: para.join('\n') })
  }
  return blocks
}

const INLINE =
  /(`+)([^`]+?)\1|!\[([^\]]*)\]\(([^)\s]*)[^)]*\)|\[([^\]]+)\]\(([^)\s]+)[^)]*\)|\*\*([^*]+)\*\*|(?<![\w*])\*([^*\s][^*]*?)\*(?![\w*])|(?<![\w`])@([A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\/[A-Za-z0-9_.-]+)?)/g

const SAFE_URL = /^https?:\/\//i

export function renderInline(text: string): Array<ReactNode> {
  const out: Array<ReactNode> = []
  let last = 0
  let n = 0
  for (const m of text.matchAll(INLINE)) {
    const idx = m.index ?? 0
    if (idx > last) {
      out.push(text.slice(last, idx))
    }
    const key = `i${n++}`
    if (m[2] !== undefined) {
      out.push(
        <code
          key={key}
          className="rounded-sm bg-muted px-1 py-px font-mono text-[0.86em] break-words"
        >
          {m[2]}
        </code>,
      )
    } else if (m[4] !== undefined) {
      // Remote media is disabled: show alt text only.
      out.push(<Fragment key={key}>{m[3] || 'image'}</Fragment>)
    } else if (m[6] !== undefined) {
      out.push(
        SAFE_URL.test(m[6]) ? (
          <a
            key={key}
            href={m[6]}
            target="_blank"
            rel="noreferrer noopener"
            className="text-primary underline underline-offset-2 hover:no-underline"
          >
            {m[5]}
          </a>
        ) : (
          <Fragment key={key}>{m[5]}</Fragment>
        ),
      )
    } else if (m[7] !== undefined) {
      out.push(<strong key={key}>{m[7]}</strong>)
    } else if (m[8] !== undefined) {
      out.push(<em key={key}>{m[8]}</em>)
    } else if (m[9] !== undefined) {
      // Mentions are shown but never linked or notified.
      out.push(
        <span key={key} className="font-mono text-[0.9em] text-muted-foreground">
          @{m[9]}
        </span>,
      )
    }
    last = idx + m[0].length
  }
  if (last < text.length) {
    out.push(text.slice(last))
  }
  return out
}

export function Markdown({ source, className }: { source: string; className?: string }) {
  return (
    <div className={cn('space-y-2.5 text-[0.93rem] leading-relaxed break-words', className)}>
      {parseBlocks(source).map((b, i) => (
        <BlockView key={i} block={b} />
      ))}
    </div>
  )
}

function BlockView({ block }: { block: Block }) {
  switch (block.type) {
    case 'p':
      return <p className="whitespace-pre-line">{renderInline(block.text)}</p>
    case 'h': {
      const size =
        block.level <= 2 ? 'text-[1.05rem] font-semibold' : 'text-[0.95rem] font-semibold'
      return <div className={cn(size, 'mt-1 tracking-tight')}>{renderInline(block.text)}</div>
    }
    case 'code':
      return (
        <pre className="overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-[0.8rem] leading-relaxed">
          <code>{block.text}</code>
        </pre>
      )
    case 'ul':
    case 'ol': {
      const Tag = block.type
      return (
        <Tag className={cn('space-y-1 pl-5', block.type === 'ul' ? 'list-disc' : 'list-decimal')}>
          {block.items.map((it, i) => (
            <li key={i} className="pl-0.5 marker:text-muted-foreground">
              {renderInline(it.text)}
              {it.children.length > 0 && (
                <ul className="mt-1 mb-2 list-[circle] space-y-1 pl-5">
                  {it.children.map((child, j) => (
                    <li key={j} className="pl-0.5 marker:text-muted-foreground">
                      {renderInline(child)}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </Tag>
      )
    }
    case 'quote':
      return (
        <blockquote className="border-l-2 border-border pl-3 text-muted-foreground">
          {renderInline(block.text)}
        </blockquote>
      )
    case 'hr':
      return <hr className="border-border" />
    case 'footer':
      return <p className="text-xs text-muted-foreground">{renderInline(block.text)}</p>
    case 'walkthrough':
      return (
        <table className="w-full table-fixed text-left text-sm [overflow-wrap:anywhere]">
          <thead className="text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="w-2/5 pb-2">
                Area
              </th>
              <th scope="col" className="pb-2">
                Changes
              </th>
            </tr>
          </thead>
          <tbody>
            {block.rows.map(([area, changes], i) => (
              <tr className="border-t border-border align-top" key={i}>
                <th scope="row" className="py-2 pr-3 font-normal">
                  {renderInline(area)}
                </th>
                <td className="py-2">{renderInline(changes)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )
    case 'details':
      return (
        <Collapsible defaultOpen={block.open} className="rounded-md border border-border">
          <CollapsibleTrigger className="group flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
            <ChevronRightIcon className="size-3.5 text-muted-foreground transition-transform group-aria-expanded:rotate-90" />
            {renderInline(block.summary)}
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="space-y-2.5 border-t border-border px-3 py-2.5">
              {block.body.map((b, i) => (
                <BlockView key={i} block={b} />
              ))}
            </div>
          </CollapsibleContent>
        </Collapsible>
      )
  }
}
