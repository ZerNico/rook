import { Link } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { StepFooter, StepFrame } from './setup-frame'
import { Button } from './ui/button'
import type { SetupStep, SetupSummary } from '../lib/setup'

/** A factual summary of what is set up. Missing parts link back to their step. */
export function DoneStep({
  summary,
  finished,
  focus,
  onBack,
  onOpen,
}: {
  summary: SetupSummary
  finished: Record<SetupStep, boolean>
  focus: boolean
  onBack: () => void
  onOpen: (step: SetupStep) => void
}) {
  const missing = (label: string, step: SetupStep) => (
    <>
      <span className="text-muted-foreground">{label}</span>{' '}
      <Button
        variant="link"
        className="h-auto p-0 align-baseline text-sm"
        onClick={() => onOpen(step)}
      >
        Set up
      </Button>
    </>
  )
  return (
    <StepFrame
      step="done"
      finished={finished}
      focus={focus}
      title={summary.ready ? 'Rook is ready' : 'Setup isn’t finished'}
      footer={
        <StepFooter onBack={onBack}>
          {summary.canReview && (
            <Button
              variant="outline"
              className="h-10 sm:h-9"
              render={<Link to="/new" search={{}} />}
            >
              Review an open pull request
            </Button>
          )}
          {summary.needsRepositories ? (
            <>
              <Button
                variant="outline"
                className="h-10 sm:h-9"
                render={<Link to="/reviews" search={{}} />}
              >
                Go to inbox
              </Button>
              <Button className="h-10 px-4 sm:h-9" onClick={() => onOpen('repositories')}>
                Connect a repository
              </Button>
            </>
          ) : (
            <Button className="h-10 px-4 sm:h-9" render={<Link to="/reviews" search={{}} />}>
              Go to inbox
            </Button>
          )}
        </StepFooter>
      }
    >
      <dl className="m-0 grid gap-2.5 text-sm">
        <Row label="GitHub">{summary.github ?? missing('Not connected', 'github')}</Row>
        <Row label="Reviewing">
          {summary.reviewing ??
            (summary.github ? (
              missing('No repositories yet', 'repositories')
            ) : (
              <span className="text-muted-foreground">Nothing yet</span>
            ))}
        </Row>
        <Row label="Model">{summary.model ?? missing('Not added', 'model')}</Row>
        <Row label="Updates">{summary.updates}</Row>
      </dl>
      {summary.canReview && (
        <p className="text-sm leading-relaxed text-muted-foreground">
          {summary.automatic > 0
            ? 'New pull requests on these repositories are reviewed when they match the repository’s rules. You can also start a review now.'
            : 'Rook reviews when you start a review. You can start one now.'}
        </p>
      )}
    </StepFrame>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] items-baseline gap-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="m-0 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  )
}
