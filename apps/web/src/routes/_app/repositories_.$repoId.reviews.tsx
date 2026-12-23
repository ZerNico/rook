import { useEffect, useState } from 'react'
import { createFileRoute, Link } from '@tanstack/react-router'
import { useInfiniteQuery } from '@tanstack/react-query'
import { ChevronLeftIcon, SearchIcon, PlusIcon } from 'lucide-react'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Spinner } from '../../components/ui/spinner'
import { PageBody } from '../../components/shell'
import { OutcomeGlyph } from '../../components/status'
import { ErrorPanel } from '../../components/route-states'
import { Portrait } from '../../components/review-desk'
import { rook } from '../../lib/api'
import { PHASE_LABEL, postingState, POSTING_LABEL } from '../../lib/review'
import { fullTime, plural, shortSha } from '../../lib/format'
import { useSnapshot } from '../../lib/use-snapshot'
import { searchString } from '../../lib/search'

export const Route = createFileRoute('/_app/repositories_/$repoId/reviews')({
  validateSearch: (raw: unknown) => ({ term: searchString(raw, 'term')?.slice(0, 200) }),
  component: RepositoryReviews,
})

function RepositoryReviews() {
  const { repoId: id } = Route.useParams()
  const { term } = Route.useSearch()
  const navigate = Route.useNavigate()
  const repo = useSnapshot().data?.repositories.find((r) => r.id === id)
  const [text, setText] = useState(term ?? '')
  const [selection, setSelection] = useState({ id, term })
  if (id !== selection.id || selection.term !== term) {
    setSelection({ id, term })
    setText(term ?? '')
  }
  useEffect(() => {
    const next = text.trim() || undefined
    if (next === term) {
      return
    }
    const timer = setTimeout(() => void navigate({ search: { term: next }, replace: true }), 220)
    return () => clearTimeout(timer)
  }, [navigate, text, term])
  const query = useInfiniteQuery({
    queryKey: ['repository-reviews', id, term],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ signal, pageParam }) =>
      rook(
        (c) =>
          c.rook.repositoryReviews({
            params: { id },
            query: { ...(term ? { q: term } : null), ...(pageParam ? { after: pageParam } : null) },
          }),
        signal,
      ),
    getNextPageParam: (page) => page.next,
    retry: false,
    refetchInterval: (query) => (query.state.data?.pages.length === 1 ? 30_000 : false),
  })
  const items = query.data?.pages.flatMap((page) => page.items) ?? []
  const fixes = query.data?.pages[0]?.fixes
  return (
    <div className="h-full overflow-y-auto">
      <PageBody className="pt-5 sm:pt-9">
        <Link
          to="/repositories"
          className="mb-4 inline-flex min-h-9 items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ChevronLeftIcon aria-hidden className="size-4" />
          Repositories
        </Link>
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="mb-1 truncate font-mono text-sm text-muted-foreground">
              {repo?.fullName}
            </p>
            <h1 className="text-[1.65rem] font-semibold tracking-tight">Review history</h1>
          </div>
          {repo && (
            <Button render={<Link to="/new" search={{ repo: id }} />}>
              <PlusIcon aria-hidden />
              New review
            </Button>
          )}
        </div>
        {fixes && (
          <div className="mb-5 text-sm">
            <p className="font-medium">
              {fixes.fixed} of {plural(fixes.posted, 'comment')} confirmed fixed (
              {Math.round((fixes.fixed / fixes.posted) * 100)}%)
            </p>
            <p className="mt-0.5 text-muted-foreground">
              Last {fixes.days} days. {fixes.open} still present,{' '}
              {fixes.posted - fixes.fixed - fixes.open} not confirmed either way. Rook only counts
              fixes it checked in a later review, so the real share can be higher.
            </p>
          </div>
        )}
        <div className="relative mb-4">
          <SearchIcon
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            className="h-10 pl-9"
            aria-label="Search repository reviews"
            placeholder="PR title, #number, branch, author or commit"
            maxLength={200}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </div>
        {query.isPending ? (
          <div role="status" className="flex items-center gap-2 py-6 text-sm">
            <Spinner />
            Loading reviews…
          </div>
        ) : items.length > 0 ? (
          <ul
            aria-label="Repository reviews"
            className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card"
          >
            {items.map((item) => {
              const posting = postingState({
                ...item,
                error: item.publicationIssue ? 'unconfirmed' : undefined,
              })
              return (
                <li key={item.id}>
                  <Link
                    to="/reviews/$id"
                    params={{ id: item.id }}
                    search={{ archive: id, term }}
                    className="flex items-start gap-3 px-4 py-3 hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <Portrait
                      lazy
                      name={item.pr.author}
                      authorId={item.pr.authorId}
                      className="mt-1 size-7"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                        <span className="min-w-0 text-[.93rem] font-medium [overflow-wrap:anywhere]">
                          <span className="mr-2 font-mono text-sm text-muted-foreground">
                            #{item.pr.number}
                          </span>
                          {item.pr.title}
                        </span>
                        <span className="inline-flex items-center gap-1.5 text-[.83rem]">
                          <OutcomeGlyph phase={item.phase} className="size-3.5" />
                          {PHASE_LABEL[item.phase]}
                          {item.findings ? ` · ${plural(item.findings, 'finding')}` : ''}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[.8rem] text-muted-foreground">
                        <code>{shortSha(item.pr.headSha)}</code>
                        {item.pass && <span>Pass {item.pass}</span>}
                        <span>{POSTING_LABEL[posting]}</span>
                        <span className="truncate" title={item.model}>
                          {item.model}
                        </span>
                        <time dateTime={item.createdAt} className="sm:ml-auto">
                          {fullTime(item.createdAt)}
                        </time>
                      </div>
                    </div>
                  </Link>
                </li>
              )
            })}
          </ul>
        ) : (
          !query.isError && (
            <p className="py-10 text-center text-sm text-muted-foreground">
              {term ? 'No reviews match this search.' : 'No reviews yet for this repository.'}
            </p>
          )
        )}
        {query.isError ? (
          <ErrorPanel
            error={query.error}
            onRetry={() =>
              void (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())
            }
          />
        ) : (
          query.hasNextPage && (
            <div className="mt-5 text-center">
              <Button
                variant="outline"
                disabled={query.isFetchingNextPage}
                onClick={() => void query.fetchNextPage()}
              >
                Load older reviews
              </Button>
            </div>
          )
        )}
      </PageBody>
    </div>
  )
}
