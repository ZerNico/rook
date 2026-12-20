import type { ReactNode } from 'react'
import type { ReviewResult, ThreadOutcome } from '@rook/core'
import { CircleCheckIcon, CircleDotIcon, TriangleAlertIcon } from 'lucide-react'
import { Disclosure } from './disclosure'
import { changeMapModel, followUpModel, threadNote } from '../lib/follow-up'
import { plural, shortSha } from '../lib/format'

const MAX_AREAS = 12

/**
 * How this review relates to the one before it on the same pull request. It reports what each
 * earlier concern turned into and never folds an unconfirmed or outdated one into "fixed". The
 * route supplies the link to the previous review so this stays router-free.
 */
export function FollowUpPanel({
  result,
  previous,
  threads,
}: {
  result: Pick<ReviewResult, 'followUp'> | undefined
  previous?: ReactNode
  /** What Rook did on GitHub for findings it verified as fixed, by follow-up index. */
  threads?: ReadonlyArray<ThreadOutcome>
}) {
  const model = followUpModel(result)
  const outcomes = new Map((threads ?? []).map((t) => [t.index, t]))
  if (!model) {
    return null
  }
  return (
    <section
      aria-label="Since the previous review"
      data-follow-up=""
      className="mb-6 min-w-0 rounded-lg border border-border bg-card px-4 py-3.5"
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 className="text-[0.95rem] leading-snug font-semibold">Since the previous review</h3>
        <span className="font-mono text-[0.78rem] text-muted-foreground" title={model.head}>
          {shortSha(model.head)}
        </span>
        {previous && <span className="ml-auto text-[0.84rem]">{previous}</span>}
      </div>
      <dl className="m-0 mt-3 grid grid-cols-3 gap-x-4 gap-y-2.5 text-[0.86rem]">
        {model.coverage.map((c) => (
          <div key={c.key} className="min-w-0" title={c.hint}>
            <dt className="text-eyebrow text-muted-foreground">{c.label}</dt>
            <dd className="tnum mt-1 truncate">{c.value}</dd>
          </div>
        ))}
      </dl>
      {model.unresolved > 0 && (
        <p className="mt-3 flex max-w-prose items-start gap-1.5 text-[0.84rem] leading-snug text-warning">
          <TriangleAlertIcon aria-hidden className="mt-[3px] size-3.5 shrink-0" />
          <span>
            {plural(model.unresolved, 'earlier finding')}{' '}
            {model.unresolved === 1 ? 'needs' : 'need'} a look.
            {!model.groups.some((group) => group.status === 'still-present') &&
              ` Rook didn’t confirm ${model.unresolved === 1 ? 'it was' : 'they were'} fixed.`}
          </span>
        </p>
      )}
      {model.total === 0 ? (
        <p className="mt-3 text-[0.82rem] leading-snug text-muted-foreground">
          The previous review reported no findings to carry forward.
        </p>
      ) : (
        <>
          <p className="tnum mt-3 text-[0.82rem] leading-snug text-muted-foreground">
            {model.summary}
          </p>
          <Disclosure
            title="Finding lifecycle"
            count={model.total}
            defaultOpen={
              model.unresolved > 0 ||
              [...outcomes.values()].some((t) => t.state !== 'resolved' && t.state !== 'waiting')
            }
            className="mt-2"
          >
            <div className="space-y-4">
              {model.groups.map((g) => (
                <div key={g.status} data-lifecycle={g.status}>
                  <h4 className="flex items-baseline gap-2 text-[0.86rem] font-medium">
                    {g.label}
                    <span className="tnum text-[0.78rem] font-normal text-muted-foreground">
                      {g.items.length}
                    </span>
                  </h4>
                  <p className="mt-0.5 text-[0.78rem] leading-snug text-muted-foreground">
                    {g.help}
                  </p>
                  <ul className="m-0 mt-1.5 list-none space-y-1.5 p-0">
                    {g.items.map((f) => (
                      <li key={f.index} className="text-[0.86rem] leading-snug">
                        <span className="[overflow-wrap:anywhere]">{f.title}</span>
                        <code className="block font-mono text-[0.75rem] text-muted-foreground [overflow-wrap:anywhere]">
                          {f.path}:{f.line}
                        </code>
                        {f.failureScenario && f.failureScenario !== f.title && (
                          <span className="mt-0.5 block text-[0.8rem] [overflow-wrap:anywhere]">
                            {f.failureScenario}
                          </span>
                        )}
                        {f.reason && (
                          <span className="mt-0.5 block text-[0.8rem] text-muted-foreground [overflow-wrap:anywhere]">
                            {f.reason}
                          </span>
                        )}
                        <ThreadNote outcome={outcomes.get(f.index)} />
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </Disclosure>
        </>
      )}
    </section>
  )
}

/** The thread's observed state on GitHub, in words and with an icon, never color alone. */
function ThreadNote({ outcome }: { outcome: ThreadOutcome | undefined }) {
  if (!outcome) {
    return null
  }
  const note = threadNote(outcome)
  const done = outcome.state === 'resolved'
  const Icon = done
    ? CircleCheckIcon
    : outcome.state === 'waiting'
      ? CircleDotIcon
      : TriangleAlertIcon
  return (
    <span
      data-thread={outcome.state}
      className="mt-1 flex items-start gap-1.5 text-[0.8rem] leading-snug text-muted-foreground"
    >
      <Icon
        aria-hidden
        className={`mt-[2px] size-3.5 shrink-0 ${done ? 'text-success' : outcome.state === 'waiting' ? '' : 'text-warning'}`}
      />
      <span className="[overflow-wrap:anywhere]">
        <span className="font-medium text-foreground">{note.label}</span>
        {note.detail && <span>. {note.detail}</span>}
      </span>
    </span>
  )
}

/** Where the change lands: areas by file count and the paths most likely to be shared contracts. */
export function ChangeMapSection({ result }: { result: Pick<ReviewResult, 'changeMap'> }) {
  const model = changeMapModel(result)
  if (!model) {
    return null
  }
  const areas = model.areas.slice(0, MAX_AREAS)
  const hidden = model.areas.length - areas.length
  return (
    <section className="mt-5 border-t border-border pt-4">
      <h4 className="mb-3 text-sm font-medium">Change map</h4>
      <dl className="m-0 mb-3 grid grid-cols-3 gap-x-4 gap-y-2.5 text-[0.82rem]">
        {model.stats.map((s) => (
          <div key={s.key} className="min-w-0">
            <dt className="text-eyebrow text-muted-foreground">{s.label}</dt>
            <dd className="tnum mt-1 truncate">{s.value}</dd>
          </div>
        ))}
      </dl>
      {areas.length > 0 && (
        <ul aria-label="Areas" className="m-0 list-none space-y-1 p-0 text-[0.84rem]">
          {areas.map((a) => (
            <li key={a.path} className="flex items-baseline justify-between gap-3">
              <code className="min-w-0 font-mono text-[0.78rem] [overflow-wrap:anywhere]">
                {a.path}
              </code>
              <span className="tnum shrink-0 text-muted-foreground">{plural(a.files, 'file')}</span>
            </li>
          ))}
        </ul>
      )}
      {hidden > 0 && (
        <p className="mt-1.5 text-[0.78rem] text-muted-foreground">
          and {plural(hidden, 'more area')}
        </p>
      )}
      {model.contracts.length > 0 && (
        <div className="mt-3">
          <p className="text-[0.82rem] font-medium">Likely contracts</p>
          <p className="mt-0.5 text-[0.78rem] leading-snug text-muted-foreground">
            Paths other code is likely to depend on. Worth a closer look.
          </p>
          <ul aria-label="Likely contracts" className="m-0 mt-1.5 list-none space-y-1 p-0">
            {model.contracts.map((c) => (
              <li key={c}>
                <code className="font-mono text-[0.78rem] [overflow-wrap:anywhere]">{c}</code>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}
