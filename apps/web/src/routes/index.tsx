// oxlint-disable typescript/only-throw-error -- TanStack Router redirect() is thrown by design
import { createFileRoute, redirect } from '@tanstack/react-router'

export const Route = createFileRoute('/')({
  beforeLoad: () => {
    throw redirect({ to: '/reviews', search: {}, replace: true })
  },
})
