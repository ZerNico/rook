import { Link, useRouter } from '@tanstack/react-router'
import { AlertCircleIcon, SearchXIcon } from 'lucide-react'
import { Button } from './ui/button'
import { ApiError, errorMessage } from '../lib/api'

export function EmptyPanel({
  icon,
  title,
  children,
  action,
}: {
  icon?: React.ReactNode
  title: string
  children?: React.ReactNode
  action?: React.ReactNode
}) {
  return (
    <div className="mx-auto flex max-w-sm flex-col items-center px-6 py-16 text-center">
      {icon && <div className="mb-3 text-muted-foreground">{icon}</div>}
      <h2 className="text-lg font-semibold tracking-tight leading-tight">{title}</h2>
      {children && (
        <p className="mt-2 text-[0.9rem] leading-snug text-muted-foreground">{children}</p>
      )}
      {action && <div className="mt-4">{action}</div>}
    </div>
  )
}

export function ErrorPanel({
  error,
  onRetry,
  title = 'Something went wrong',
}: {
  error: unknown
  onRetry?: () => void
  title?: string
}) {
  const network = error instanceof ApiError && error.isNetwork
  return (
    <EmptyPanel
      icon={<AlertCircleIcon aria-hidden className="size-6 text-destructive" />}
      title={network ? 'Cannot reach Rook' : title}
      action={
        onRetry && (
          <Button variant="outline" size="sm" onClick={onRetry}>
            Try again
          </Button>
        )
      }
    >
      {errorMessage(error)}
    </EmptyPanel>
  )
}

export function RouteError({ error, reset }: { error: unknown; reset: () => void }) {
  const router = useRouter()
  return (
    <div className="grid min-h-dvh place-items-center bg-background">
      <ErrorPanel
        error={error}
        onRetry={() => {
          reset()
          void router.invalidate()
        }}
      />
    </div>
  )
}

export function NotFound() {
  return (
    <div className="grid min-h-[60dvh] place-items-center">
      <EmptyPanel
        icon={<SearchXIcon aria-hidden className="size-6" />}
        title="Nothing here"
        action={
          <Button variant="outline" size="sm" render={<Link to="/reviews" search={{}} />}>
            Go to reviews
          </Button>
        }
      >
        That page does not exist.
      </EmptyPanel>
    </div>
  )
}
