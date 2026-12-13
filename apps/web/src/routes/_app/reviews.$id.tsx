import { createFileRoute } from '@tanstack/react-router'
import { ReviewDetail } from '../../components/review-detail'
import { WORKSPACE_TABS } from '../../components/review-workspace'
import type { ReviewSearch } from '../../lib/search'
import { searchPositiveInt, searchString } from '../../lib/search'

export const Route = createFileRoute('/_app/reviews/$id')({
  validateSearch: (s: unknown): ReviewSearch => {
    const tabValue = searchString(s, 'tab')
    return {
      tab: WORKSPACE_TABS.find((t) => t === tabValue),
      file: searchString(s, 'file'),
      line: searchPositiveInt(s, 'line'),
      finding: searchString(s, 'finding'),
      issue: searchPositiveInt(s, 'issue'),
      scope: searchString(s, 'scope') === 'pass' ? 'pass' : undefined,
      archive: searchString(s, 'archive'),
      term: searchString(s, 'term')?.slice(0, 200),
      focus: searchPositiveInt(s, 'focus') === 1 ? 1 : undefined,
    }
  },
  component: ReviewRoute,
})

function ReviewRoute() {
  const { id } = Route.useParams()
  return <ReviewDetail key={id} id={id} search={Route.useSearch()} />
}
