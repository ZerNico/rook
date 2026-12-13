import { useMemo } from 'react'
import { languageFor, languageLabel, TOKEN_CLASS, tokenizeLines } from '../lib/highlight'
import type { Token } from '../lib/highlight'
import { cn } from '../lib/utils'

/**
 * Tokens as React text nodes. Repository text is only ever a child string, never markup, so a
 * line like `<img onerror=…>` stays inert text.
 */
export function HighlightedText({ tokens }: { tokens: ReadonlyArray<Token> }) {
  return (
    <>
      {tokens.map((t, i) => {
        const cls = TOKEN_CLASS[t.kind]
        return cls ? (
          <span key={i} className={cls}>
            {t.text}
          </span>
        ) : (
          t.text
        )
      })}
    </>
  )
}

/**
 * A quiet, syntax-highlighted snippet. The language comes from `path` (extension or well-known
 * file name); anything unrecognised renders as plain text.
 *
 * `wrap` (default true) wraps long lines. Without it the block scrolls sideways and becomes a
 * focusable, labelled region so keyboard users can scroll it.
 */
export function CodeBlock({
  code,
  path,
  wrap = true,
  className,
}: {
  code: string
  path: string
  wrap?: boolean
  className?: string
}) {
  const language = languageFor(path)
  const label = languageLabel(path)
  const lines = useMemo(() => tokenizeLines(code.split('\n'), language), [code, language])
  return (
    <pre
      {...(wrap ? {} : { tabIndex: 0, role: 'region', 'aria-label': `Code, ${label}` })}
      data-language={language ?? 'text'}
      className={cn(
        'rounded-md border border-border bg-subtle px-3 py-2 font-mono text-[0.75rem] leading-[1.5] text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
        wrap ? 'break-words whitespace-pre-wrap [overflow-wrap:anywhere]' : 'overflow-x-auto',
        className,
      )}
    >
      <code>
        {lines.map((tokens, i) => (
          <span key={i}>
            <HighlightedText tokens={tokens} />
            {i < lines.length - 1 ? '\n' : null}
          </span>
        ))}
      </code>
    </pre>
  )
}
