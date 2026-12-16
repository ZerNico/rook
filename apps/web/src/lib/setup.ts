import type { Provider, Repository, RepositoryDefaults, Status } from '@rook/core'
import { hostOf, plural } from './format'

/** The first-run wizard at `/welcome`. Progress comes from server state, never only the URL. */
export type SetupStep = 'github' | 'repositories' | 'model' | 'done'

export const SETUP_STEPS: ReadonlyArray<{ id: SetupStep; label: string }> = [
  { id: 'github', label: 'GitHub' },
  { id: 'repositories', label: 'Repositories' },
  { id: 'model', label: 'Model' },
  { id: 'done', label: 'Done' },
]

export const isSetupStep = (value: unknown): value is SetupStep =>
  SETUP_STEPS.some((s) => s.id === value)

export interface SetupFacts {
  connected: boolean
  repositories: number
  providers: number
}

/** Which steps the server says are finished. Done is never finished, it's where you land. */
export function finishedSteps(facts: SetupFacts): Record<SetupStep, boolean> {
  return {
    github: facts.connected,
    repositories: facts.connected && facts.repositories > 0,
    model: facts.providers > 0,
    done: false,
  }
}

/** Where to resume when the address doesn't name a step: the first one still open. */
export function resumeStep(facts: SetupFacts): SetupStep {
  const finished = finishedSteps(facts)
  return SETUP_STEPS.find((s) => !finished[s.id])?.id ?? 'done'
}

export const nextStep = (step: SetupStep): SetupStep =>
  SETUP_STEPS[Math.min(SETUP_STEPS.findIndex((s) => s.id === step) + 1, SETUP_STEPS.length - 1)].id
export const previousStep = (step: SetupStep): SetupStep | undefined =>
  SETUP_STEPS[SETUP_STEPS.findIndex((s) => s.id === step) - 1]?.id

/** The step 1 choice, stored as the mode new repositories get. */
export type Posting = 'post' | 'read'
export const postingOf = (defaults: RepositoryDefaults | undefined): Posting =>
  defaults?.mode === 'private' ? 'read' : 'post'
export const modeFor = (posting: Posting): RepositoryDefaults['mode'] =>
  posting === 'post' ? 'publish' : 'private'

/** Per-repository choices in the wizard, in plain words. Same values as the Repositories page. */
export const REPOSITORY_CHOICES: Array<{ value: RepositoryDefaults['mode']; label: string }> = [
  { value: 'publish', label: 'Review and post' },
  { value: 'private', label: 'Private' },
  { value: 'manual', label: 'Manual only' },
]
export const repositoryMode = (repo: Repository): RepositoryDefaults['mode'] =>
  !repo.enabled ? 'manual' : repo.publish ? 'publish' : 'private'

/** Endpoint presets. They fill the endpoint only; the model and key stay yours to enter. */
export const MODEL_PRESETS = [
  { id: 'openai', label: 'OpenAI', url: 'https://api.openai.com/v1', model: 'gpt-5' },
  { id: 'openrouter', label: 'OpenRouter', url: 'https://openrouter.ai/api/v1', model: '' },
  { id: 'ollama', label: 'Ollama', url: 'http://localhost:11434/v1', model: '' },
] as const
export type PresetId = (typeof MODEL_PRESETS)[number]['id'] | 'other'

export const presetFor = (endpoint: string) =>
  MODEL_PRESETS.find((p) => p.url === endpoint.trim().replace(/\/+$/, ''))

/** A provider needs a name. The wizard doesn't ask for one: it uses the preset or the host. */
export function providerName(endpoint: string): string {
  return (presetFor(endpoint)?.label ?? (hostOf(endpoint.trim()) || 'Model')).slice(0, 200)
}

/** Loopback in the endpoint means the machine or container Rook runs in, not the browser. */
export function pointsAtRookItself(endpoint: string): boolean {
  try {
    const host = new URL(endpoint.trim()).hostname.replaceAll(/^\[|\]$/g, '')
    return host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host)
  } catch {
    return false
  }
}

export interface SetupSummary {
  ready: boolean
  github?: string
  reviewing?: string
  model?: string
  updates: string
  /** Something can be reviewed now, so the picker is useful. */
  canReview: boolean
  /** GitHub is connected but no repository is, so connecting one comes first. */
  needsRepositories: boolean
  automatic: number
}

/** The Done step: what is set up, in plain facts. Missing parts are left undefined. */
export function setupSummary(input: {
  status: Status | undefined
  slug: string | undefined
  repositories: ReadonlyArray<Repository>
  providers: ReadonlyArray<Provider>
  defaults: RepositoryDefaults | undefined
}): SetupSummary {
  const { slug, repositories, providers, defaults } = input
  const automatic = repositories.filter((r) => r.enabled).length
  const posting =
    repositories.length > 0
      ? repositories.some((r) => r.enabled && r.publish)
      : defaults?.mode === 'publish'
  const provider = providers[0]
  return {
    // Ready means a review can run: an App, a repository and a model.
    ready: Boolean(slug && provider && repositories.length > 0),
    github: slug ? `${slug}, posting ${posting ? 'on' : 'off'}` : undefined,
    reviewing: !slug
      ? undefined
      : automatic > 0
        ? `${plural(automatic, 'repository', 'repositories')}, new pull requests`
        : repositories.length > 0
          ? 'Only reviews you start'
          : undefined,
    model: provider ? `${provider.model} on ${hostOf(provider.baseUrl)}` : undefined,
    // Only claim instant updates once GitHub has actually delivered one.
    updates: input.status?.host?.webhook?.lastDeliveryAt
      ? 'Instant, through GitHub'
      : 'Rook checks GitHub every 30 seconds',
    canReview: Boolean(slug && repositories.length > 0 && provider),
    needsRepositories: Boolean(slug) && repositories.length === 0,
    automatic,
  }
}
