import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query'
import type { QueryClient } from '@tanstack/react-query'
import type { Repository, RepositoryDefaults, Review, Snapshot, Status } from '@rook/core'
import type {
  ConnectHost,
  CreatePreview,
  LearningEdit,
  Login,
  SaveProvider,
  SettingsPatch,
  Setup,
  StartRegistration,
} from '@rook/api'
import { ApiError, rook } from './api'

export const keys = {
  status: ['status'] as const,
  settings: ['settings'] as const,
  repositoryDefaults: ['repository-defaults'] as const,
  snapshot: ['snapshot'] as const,
  review: (id: string) => ['review', id] as const,
  series: (id: string) => ['series', id] as const,
  /** Prefix of every cached publication plan. */
  publications: ['publication'] as const,
  publication: (id: string) => ['publication', id] as const,
  pulls: (repoId: string) => ['pulls', repoId] as const,
  /** Prefix of every repository's learnings. */
  learningsAll: ['learnings'] as const,
  learnings: (repoId: string) => ['learnings', repoId] as const,
  /** Prefix of every repository's answers in review threads. */
  threadRepliesAll: ['thread-replies'] as const,
  threadReplies: (repoId: string) => ['thread-replies', repoId] as const,
}

/** Retry transient failures once; a 4xx (missing, forbidden) will not get better by waiting. */
export const retryTransient = (count: number, error: unknown) =>
  count < 1 && !(error instanceof ApiError && error.status >= 400 && error.status < 500)

const ms = (iso: string) => {
  const t = Date.parse(iso)
  return Number.isNaN(t) ? 0 : t
}

/**
 * A snapshot fetched late must never overwrite a newer revision that an event-driven refetch
 * already delivered. Keep whichever copy of a review was updated last.
 */
export function pickNewerReview(old: Review | undefined, next: Review): Review {
  if (!old) {
    return next
  }
  const a = ms(old.updatedAt)
  const b = ms(next.updatedAt)
  if (a > b) {
    return old
  }
  if (a === b && old.activity.length > next.activity.length) {
    return old
  }
  return next
}

export function mergeSnapshot(old: Snapshot | undefined, next: Snapshot): Snapshot {
  if (!old) {
    return next
  }
  const oldById = new Map(old.reviews.map((r) => [r.id, r]))
  return {
    ...next,
    cursor: Math.max(old.cursor, next.cursor),
    reviews: next.reviews.map((r) => pickNewerReview(oldById.get(r.id), r)),
  }
}

export const statusQuery = queryOptions({
  queryKey: keys.status,
  queryFn: ({ signal }) => rook((c) => c.rook.status(), signal),
  staleTime: 15_000,
  retry: false,
})

export const settingsQuery = queryOptions({
  queryKey: keys.settings,
  queryFn: ({ signal }) => rook((c) => c.rook.getSettings(), signal),
  retry: retryTransient,
})

/** Sends only the changed limits and caches the server's effective settings from the reply. */
export function useSaveSettings() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (patch: SettingsPatch) => rook((c) => c.rook.updateSettings({ payload: patch })),
    onSuccess: (settings) => qc.setQueryData(keys.settings, settings),
    // A rejected field (for example one that became locked) means our copy is out of date.
    onError: () => qc.invalidateQueries({ queryKey: keys.settings }),
  })
}

export const repositoryDefaultsQuery = queryOptions({
  queryKey: keys.repositoryDefaults,
  queryFn: ({ signal }) => rook((c) => c.rook.getRepositoryDefaults(), signal),
  retry: retryTransient,
})

export function useSaveRepositoryDefaults() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (defaults: RepositoryDefaults) =>
      rook((c) => c.rook.setRepositoryDefaults({ payload: defaults })),
    onSuccess: (defaults) => qc.setQueryData(keys.repositoryDefaults, defaults),
    onError: () => qc.invalidateQueries({ queryKey: keys.repositoryDefaults }),
  })
}

/** Generates a new webhook secret and points the App's webhook at this server. */
export function useEnableWebhook() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () => rook((c) => c.rook.enableHostWebhook({ payload: {} })),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.status }),
  })
}

export function useStartRegistration() {
  return useMutation({
    mutationFn: (input: StartRegistration) =>
      rook((c) => c.rook.startGithubRegistration({ payload: input })),
  })
}

export function useFinishRegistration() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { code: string; state: string }) =>
      rook((c) => c.rook.finishGithubRegistration({ payload: input })),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.status })
      void qc.invalidateQueries({ queryKey: keys.snapshot })
    },
  })
}

export const snapshotQuery = queryOptions({
  queryKey: keys.snapshot,
  // Merge with what is cached so a late response can never move the UI backwards.
  queryFn: async ({ signal, client }) =>
    mergeSnapshot(
      client.getQueryData<Snapshot>(keys.snapshot),
      await rook((c) => c.rook.snapshot(), signal),
    ),
  retry: retryTransient,
})

export const reviewQuery = (id: string) =>
  queryOptions({
    queryKey: keys.review(id),
    queryFn: async ({ signal, client }) =>
      pickNewerReview(
        client.getQueryData<Review>(keys.review(id)),
        await rook((c) => c.rook.review({ params: { id } }), signal),
      ),
    retry: retryTransient,
  })

export const publicationQuery = (id: string, enabled: boolean) =>
  queryOptions({
    queryKey: keys.publication(id),
    queryFn: ({ signal }) => rook((c) => c.rook.publication({ params: { id } }), signal),
    enabled,
    retry: retryTransient,
  })

export const pullsQuery = (repoId: string | undefined) =>
  queryOptions({
    queryKey: keys.pulls(repoId ?? ''),
    queryFn: ({ signal }) => rook((c) => c.rook.pulls({ params: { id: repoId ?? '' } }), signal),
    enabled: Boolean(repoId),
    staleTime: 20_000,
    retry: retryTransient,
  })

/** Put a mutation result into both the list and detail caches without waiting for an event. */
export function upsertReview(qc: QueryClient, review: Review) {
  qc.setQueryData<Review>(keys.review(review.id), (old) => pickNewerReview(old, review))
  qc.setQueryData<Snapshot>(keys.snapshot, (old) => {
    if (!old) {
      return old
    }
    const exists = old.reviews.some((r) => r.id === review.id)
    const reviews = exists
      ? old.reviews.map((r) => (r.id === review.id ? pickNewerReview(r, review) : r))
      : [review, ...old.reviews]
    return { ...old, reviews }
  })
}

export function useStartReview() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: CreatePreview) => rook((c) => c.rook.createPreview({ payload: input })),
    onSuccess: (review) => upsertReview(qc, review),
  })
}

export function useReviewAction(action: 'cancel' | 'retry' | 'continueReview') {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => rook((c) => c.rook[action]({ params: { id }, payload: {} })),
    onSuccess: (review) => {
      upsertReview(qc, review)
      void qc.invalidateQueries({ queryKey: keys.publication(review.id) })
      if (action === 'continueReview' && review.series?.previousId) {
        void qc.invalidateQueries({ queryKey: keys.review(review.series.previousId) })
        void qc.invalidateQueries({ queryKey: keys.snapshot })
      }
    },
  })
}

/**
 * One explicit publish of a completed private review. Never retried automatically: a write may
 * already have reached GitHub. A failure refreshes the review, list and plan, because the server
 * may have changed the preview flag or the plan's confirmation.
 */
export function usePublishReview() {
  const qc = useQueryClient()
  return useMutation({
    retry: false,
    mutationFn: (input: { id: string; confirmation: string }) =>
      rook((c) =>
        c.rook.publishReview({
          params: { id: input.id },
          payload: { confirmation: input.confirmation },
        }),
      ),
    onSuccess: (review) => {
      upsertReview(qc, review)
      void qc.invalidateQueries({ queryKey: keys.publication(review.id) })
    },
    onError: (_error, input) => {
      void qc.invalidateQueries({ queryKey: keys.review(input.id) })
      void qc.invalidateQueries({ queryKey: keys.snapshot })
      void qc.invalidateQueries({ queryKey: keys.publication(input.id) })
    },
  })
}

export type ProviderInput = SaveProvider

export function useSetDefaultProvider() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) =>
      rook((c) => c.rook.setDefaultProvider({ params: { id }, payload: {} })),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.snapshot }),
  })
}

export function useSaveProvider() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: ProviderInput) => rook((c) => c.rook.saveProvider({ payload: input })),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.snapshot }),
  })
}

export function useDeleteProvider() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => rook((c) => c.rook.deleteProvider({ params: { id }, payload: {} })),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.snapshot }),
  })
}

export function useTestProvider() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => rook((c) => c.rook.testProvider({ params: { id }, payload: {} })),
    // The server may discover model limits while testing. Read them back from the snapshot;
    // the browser never calls the provider endpoint itself.
    onSettled: () => qc.invalidateQueries({ queryKey: keys.snapshot }),
  })
}

export function useConnectHost() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: ConnectHost) => rook((c) => c.rook.connectHost({ payload: input })),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.status })
      void qc.invalidateQueries({ queryKey: keys.snapshot })
    },
  })
}

export function useSyncRepositories() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () => rook((c) => c.rook.syncHostRepositories({ payload: {} })),
    onSuccess: (repositories) => {
      void qc.invalidateQueries({ queryKey: keys.status })
      qc.setQueryData<Snapshot>(keys.snapshot, (old) => (old ? { ...old, repositories } : old))
      void qc.invalidateQueries({ queryKey: keys.snapshot })
    },
  })
}

export function useSavePathFilters() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, pathFilters }: { id: string; pathFilters: Array<string> }) =>
      rook((c) => c.rook.setPathFilters({ params: { id }, payload: { pathFilters } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.snapshot }),
  })
}

/** Saves the authors and title keywords whose pull requests automatic reviews skip. */
export function useSetSkipRules() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { id: string; authors: Array<string>; titleKeywords: Array<string> }) =>
      rook((c) =>
        c.rook.setSkipRules({
          params: { id: input.id },
          payload: { authors: input.authors, titleKeywords: input.titleKeywords },
        }),
      ),
    onSuccess: (repository) => {
      qc.setQueryData<Snapshot>(keys.snapshot, (old) =>
        old
          ? {
              ...old,
              repositories: old.repositories.map((r) => (r.id === repository.id ? repository : r)),
            }
          : old,
      )
    },
  })
}

/**
 * Chooses which pull request target branches automatic reviews follow. `null` removes the override
 * so `.coderabbit.yaml` (or the default branch) decides again. Never optimistic: the reply is the
 * stored repository, which is what the screen shows.
 */
export function useSetBaseBranches() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { id: string; baseBranches: Array<string> | null }) =>
      rook((c) =>
        c.rook.setBaseBranches({
          params: { id: input.id },
          payload: { baseBranches: input.baseBranches },
        }),
      ),
    onSuccess: (repository) => {
      qc.setQueryData<Snapshot>(keys.snapshot, (old) =>
        old
          ? {
              ...old,
              repositories: old.repositories.map((r) => (r.id === repository.id ? repository : r)),
            }
          : old,
      )
    },
    onSettled: () => qc.invalidateQueries({ queryKey: keys.snapshot }),
  })
}

/**
 * Turns Rook's optional PR-description summary on or off for one repository. It is independent of
 * posting flags. The reply is the stored repository; every cached plan is refreshed because the
 * server's digest and `description` depend on this setting. Never optimistic: the setting changes
 * what a later publish writes to GitHub, so the screen must show what the server actually stored.
 */
export function useSetDescriptionSummary() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { id: string; descriptionSummary: boolean; summaryDisabled?: boolean }) =>
      rook((c) =>
        c.rook.setDescriptionSummary({
          params: { id: input.id },
          payload: {
            descriptionSummary: input.descriptionSummary,
            ...(input.summaryDisabled ? { summaryDisabled: true } : null),
          },
        }),
      ),
    onSuccess: (repository) => {
      qc.setQueryData<Snapshot>(keys.snapshot, (old) =>
        old
          ? {
              ...old,
              repositories: old.repositories.map((r) => (r.id === repository.id ? repository : r)),
            }
          : old,
      )
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.snapshot })
      void qc.invalidateQueries({ queryKey: keys.publications })
    },
  })
}

/**
 * Chooses which public progress Rook may show while an automatic published review runs: a status
 * check, a progress comment, both or neither. Both values are always sent, so one toggle cannot
 * resurrect a stale value for the other. Saving writes nothing to GitHub and never changes the
 * review or posting mode. Never optimistic: the reply is the stored repository.
 */
export function useSetThreadResolution() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { id: string; resolveAddressed: boolean }) =>
      rook((c) =>
        c.rook.setThreadResolution({
          params: { id: input.id },
          payload: { resolveAddressed: input.resolveAddressed },
        }),
      ),
    onSuccess: (repository) => {
      qc.setQueryData<Snapshot>(keys.snapshot, (old) =>
        old
          ? {
              ...old,
              repositories: old.repositories.map((r) => (r.id === repository.id ? repository : r)),
            }
          : old,
      )
    },
    onSettled: () => qc.invalidateQueries({ queryKey: keys.snapshot }),
  })
}

export function useSetRepositoryProgress() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { id: string; progressChecks: boolean; progressComment: boolean }) =>
      rook((c) =>
        c.rook.setRepositoryProgress({
          params: { id: input.id },
          payload: {
            progressChecks: input.progressChecks,
            progressComment: input.progressComment,
          },
        }),
      ),
    onSuccess: (repository) => {
      qc.setQueryData<Snapshot>(keys.snapshot, (old) =>
        old
          ? {
              ...old,
              repositories: old.repositories.map((r) => (r.id === repository.id ? repository : r)),
            }
          : old,
      )
    },
    onSettled: () => qc.invalidateQueries({ queryKey: keys.snapshot }),
  })
}

export function usePatchRepository() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { id: string; enabled: boolean; publish: boolean }) =>
      rook((c) =>
        c.rook.setRepositoryFlags({
          params: { id: input.id },
          payload: { enabled: input.enabled, publish: input.publish },
        }),
      ),
    onMutate: async (input) => {
      await qc.cancelQueries({ queryKey: keys.snapshot })
      const previous = qc.getQueryData<Snapshot>(keys.snapshot)
      qc.setQueryData<Snapshot>(keys.snapshot, (old) =>
        old
          ? {
              ...old,
              repositories: old.repositories.map((r) =>
                r.id === input.id ? { ...r, enabled: input.enabled, publish: input.publish } : r,
              ),
            }
          : old,
      )
      return { previous }
    },
    onError: (_e, _i, ctx) => {
      if (ctx?.previous) {
        qc.setQueryData(keys.snapshot, ctx.previous)
      }
    },
    onSettled: () => qc.invalidateQueries({ queryKey: keys.snapshot }),
  })
}

export function useAuthMutations() {
  const qc = useQueryClient()
  const setStatus = (status: Status) => {
    qc.setQueryData(keys.status, status)
  }
  return {
    login: useMutation({
      mutationFn: (input: Login) => rook((c) => c.rook.login({ payload: input })),
      onSuccess: setStatus,
    }),
    setup: useMutation({
      mutationFn: (input: Setup) => rook((c) => c.rook.setup({ payload: input })),
      onSuccess: setStatus,
    }),
    logout: useMutation({
      mutationFn: () => rook((c) => c.rook.logout({ payload: {} })),
      onSuccess: setStatus,
    }),
  }
}

/** Guidance people taught Rook for one repository. Refetched on every live snapshot event. */
export const learningsQuery = (repoId: string) =>
  queryOptions({
    queryKey: keys.learnings(repoId),
    queryFn: ({ signal }) => rook((c) => c.rook.learnings({ params: { id: repoId } }), signal),
    retry: retryTransient,
  })

/** Rook's recent answers in review threads on one repository, with their usage. */
export const threadRepliesQuery = (repoId: string) =>
  queryOptions({
    queryKey: keys.threadReplies(repoId),
    queryFn: ({ signal }) => rook((c) => c.rook.threadReplies({ params: { id: repoId } }), signal),
    retry: retryTransient,
  })

const storeRepository = (qc: QueryClient, repository: Repository) =>
  qc.setQueryData<Snapshot>(keys.snapshot, (old) =>
    old
      ? {
          ...old,
          repositories: old.repositories.map((r) => (r.id === repository.id ? repository : r)),
        }
      : old,
  )

/** Whether Rook answers people in its own review threads. Publishing repositories only. */
export function useSetReplyInThreads() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { id: string; replyInThreads: boolean }) =>
      rook((c) =>
        c.rook.setReplyInThreads({
          params: { id: input.id },
          payload: { replyInThreads: input.replyInThreads },
        }),
      ),
    onSuccess: (repository) => storeRepository(qc, repository),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.snapshot }),
  })
}

/** Whether new learnings wait for approval before reviews use them. */
export function useSetApproveLearnings() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { id: string; approveLearnings: boolean }) =>
      rook((c) =>
        c.rook.setApproveLearnings({
          params: { id: input.id },
          payload: { approveLearnings: input.approveLearnings },
        }),
      ),
    onSuccess: (repository) => storeRepository(qc, repository),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.snapshot }),
  })
}

/** Edit, approve, enable or disable one learning. Never optimistic: the reply is what's stored. */
export function useUpdateLearning(repoId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { learningId: string } & LearningEdit) =>
      rook((c) =>
        c.rook.updateLearning({
          params: { id: repoId, learningId: input.learningId },
          payload: {
            text: input.text,
            path: input.path,
            state: input.state,
            updatedAt: input.updatedAt,
          },
        }),
      ),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.learnings(repoId) }),
  })
}

export function useDeleteLearning(repoId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (learningId: string) =>
      rook((c) => c.rook.deleteLearning({ params: { id: repoId, learningId }, payload: {} })),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.learnings(repoId) }),
  })
}
