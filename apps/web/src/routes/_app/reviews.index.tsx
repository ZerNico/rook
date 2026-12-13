import { createFileRoute } from '@tanstack/react-router'
import { ReviewHome } from '../../components/review-home'

export const Route = createFileRoute('/_app/reviews/')({ component: ReviewHome })
