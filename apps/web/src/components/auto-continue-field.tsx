import { useId } from 'react'
import { Input } from './ui/input'
import { Switch } from './ui/switch'
import { effectivePassLimit } from '../lib/auto-continue'
import { formatNumber } from '../lib/review-limits'

type Parsed = { value: number } | { error: string } | undefined

/**
 * The opt-in for private auto continuation, shown under Review options in the new-review dialog.
 * Off means exactly one pass.
 * Turning it on asks the operator to type the most tokens the whole review may use; there is no
 * suggested number, so no spend is authorised until someone writes one down.
 */
export function AutoContinueField({
  enabled,
  onEnabledChange,
  text,
  onTextChange,
  parsed,
  perPass,
  perPassState,
  host,
  resuming = false,
}: {
  enabled: boolean
  onEnabledChange: (enabled: boolean) => void
  text: string
  onTextChange: (text: string) => void
  parsed: Parsed
  /** The per-review Tokens limit in force, from Settings → Review limits. */
  perPass: number | undefined
  perPassState: 'loading' | 'ready' | 'unavailable'
  host: string
  resuming?: boolean
}) {
  const id = useId()
  const total = parsed && 'value' in parsed ? parsed.value : undefined
  // Stay quiet until something has been typed; an empty field is not an error yet.
  const error = parsed && 'error' in parsed && text.trim() ? parsed.error : undefined
  const pass = total === undefined ? undefined : effectivePassLimit(total, perPass)
  return (
    <div className="space-y-2.5">
      <label className="flex items-start gap-3 py-1 text-[0.86rem] leading-snug">
        <Switch
          size="sm"
          className="mt-[3px]"
          aria-label="Continue automatically"
          checked={enabled}
          onCheckedChange={(v) => onEnabledChange(Boolean(v))}
        />
        <span className="min-w-0">
          <span className="block font-medium">Continue automatically</span>
          <span className="block text-[0.8rem] text-muted-foreground">
            {enabled
              ? 'Rook may start more private passes on its own until the total below is used.'
              : `Off: one pass${perPass === undefined ? '' : `, up to ${formatNumber(perPass)} tokens`}. Continue by hand if incomplete.`}
          </span>
        </span>
      </label>
      {enabled && (
        <div className="space-y-1.5 border-t border-border pt-2.5">
          <label htmlFor={id} className="block text-[0.82rem] font-medium">
            Total token budget
          </label>
          <Input
            id={id}
            value={text}
            onChange={(e) => onTextChange(e.target.value)}
            inputMode="numeric"
            autoComplete="off"
            spellCheck={false}
            placeholder="Type a number of tokens"
            aria-invalid={error ? true : undefined}
            aria-describedby={`${id}-n`}
            className="h-10 w-full font-mono tabular-nums sm:h-9"
          />
          <div id={`${id}-n`} className="space-y-1 text-[0.78rem] leading-snug">
            {error ? (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            ) : total === undefined ? (
              <p className="text-muted-foreground">
                {resuming ? 'For the remaining passes only.' : 'Across all passes of this review.'}{' '}
                Between 1,000 and 20,000,000.
              </p>
            ) : (
              <>
                <p className="text-muted-foreground">
                  {pass !== undefined
                    ? `Each pass: up to ${formatNumber(pass)} tokens${pass < (perPass ?? 0) ? ', your total' : ', your review limit'}.`
                    : resuming
                      ? 'Applies from this pass onward. Per-pass limits still apply.'
                      : perPassState === 'loading'
                        ? 'Each pass: reading your review limit…'
                        : 'Each pass: your review limit could not be read. Check Settings.'}
                </p>
                <p className="text-muted-foreground">
                  Potential charge: up to about{' '}
                  <span className="tnum font-medium text-foreground">{formatNumber(total)}</span>{' '}
                  tokens {resuming ? 'using' : 'billed by'}{' '}
                  <span className="font-mono text-foreground [overflow-wrap:anywhere]">{host}</span>
                  .
                </p>
              </>
            )}
            <p className="text-muted-foreground">
              A stop threshold on usage the provider reports, not a billing guarantee.
            </p>
          </div>
        </div>
      )}
    </div>
  )
}
