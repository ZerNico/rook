import type { ReactNode } from 'react'
import { Button } from './ui/button'
import { Spinner } from './ui/spinner'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from './ui/dialog'
import { FormError } from './form'

/** A small modal for consequential choices. Focus is trapped and restored by UI SDK Dialog. */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  destructive,
  pending,
  confirmDisabled,
  error,
  onConfirm,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description?: ReactNode
  confirmLabel: string
  destructive?: boolean
  pending?: boolean
  /** Keeps the confirm button inert without implying a request is running. */
  confirmDisabled?: boolean
  error?: string
  onConfirm: () => void
  children?: ReactNode
}) {
  return (
    <Dialog open={open} onOpenChange={(o) => !pending && onOpenChange(o)}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md">
        <DialogTitle className="text-lg font-semibold tracking-tight leading-none tracking-[-0.01em]">
          {title}
        </DialogTitle>
        <DialogDescription className="text-[0.9rem] leading-snug text-muted-foreground">
          {description}
        </DialogDescription>
        {children}
        <FormError>{error}</FormError>
        <DialogFooter className="flex flex-row justify-end gap-2">
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={pending}>
            Cancel
          </Button>
          <Button
            variant={destructive ? 'destructive' : 'default'}
            onClick={onConfirm}
            disabled={pending || confirmDisabled}
          >
            {pending && <Spinner />}
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
