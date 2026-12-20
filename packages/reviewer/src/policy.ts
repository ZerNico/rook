// Effective review policy, resolved from the trusted base revision only. Pure: callers supply file
// contents read from Git. Sources are applied in order: built-ins, CodeRabbit adapter, `.rook.yaml`.
// Repository sources may narrow access and reduce budgets, never widen them.
import type { PullRequest } from '@rook/core'
import { RE2JS } from 're2js'
import { minimatch } from 'minimatch'
import { parseDocument } from 'yaml'

export interface Budget {
  /** Wall-clock limit for the whole run, including verification. */
  wallSeconds: number
  /** Total model requests across investigation, final answers and verification. */
  maxRequests: number
  /** Total tool calls across investigation and verification. */
  maxToolCalls: number
  /** Total input + output tokens, enforced when the provider reports usage. */
  maxTokens: number
  /** Candidates sent to independent verification. */
  maxVerifications: number
  /** Reported findings after verification. */
  maxFindings: number
  /** Changed files included in the review. */
  maxFiles: number
  /** Total diff bytes admitted to the review (split across requests to fit the model). */
  maxDiffBytes: number
  /** Diff bytes for a single file. */
  maxFileDiffBytes: number
  /** One primary review, optionally followed by an independent read with spare budget. */
  investigators: number
}

// Operator-facing ceilings. The scheduler scales untouched values down on
// smaller changes and can only reduce the trusted per-pass caps.
export const defaultBudget: Budget = {
  wallSeconds: 3600,
  maxRequests: 240,
  maxToolCalls: 400,
  maxTokens: 4_000_000,
  maxVerifications: 20,
  maxFindings: 15,
  maxFiles: 400,
  maxDiffBytes: 2_000_000,
  maxFileDiffBytes: 1_500_000,
  investigators: 1,
}

export interface Exclusion {
  pattern: string
  source: string
  reason: string
  /** Secret exclusions are enforced and cannot be removed by repository configuration. */
  enforced: boolean
  nocase: boolean
}

export interface Guidance {
  source: string
  /** Directory scope ('' for repository root) or glob list the guidance applies to. */
  scope: { dir: string } | { globs: Array<string>; exclude: Array<string>; base: string }
  text: string
}

/**
 * Review guidance a maintainer taught Rook, supplied by the server. `path` is a repository glob or
 * null for the whole repository. Never read from the reviewed repository.
 */
export interface ReviewLearning {
  id: string
  text: string
  path: string | null
}

export interface PolicySetting {
  key: string
  value: string
  source: string
}

export interface Policy {
  exclusions: Array<Exclusion>
  /** CodeRabbit-style include patterns. When non-empty, files must match at least one. */
  includes: Array<{ pattern: string; source: string }>
  /** Independent operator allowlist; never OR with repository includes. */
  operatorIncludes?: Array<string>
  guidance: Array<Guidance>
  /** Every enabled learning for this repository, sorted by ID. Absent when there are none. */
  learnings?: Array<ReviewLearning>
  settings: Array<PolicySetting>
  budget: Budget
  sources: Array<string>
  warnings: Array<string>
  /** Problems that affect file access. Inference must not start while any exist. */
  errors: Array<string>
}

const SECRET_PATTERNS = [
  '**/.env',
  '**/.env.*',
  '**/*.pem',
  '**/*.key',
  '**/*.p12',
  '**/*.pfx',
  '**/*.jks',
  '**/*.keystore',
  '**/*.secret',
  '**/*.secrets',
  '**/id_rsa*',
  '**/id_dsa*',
  '**/id_ecdsa*',
  '**/id_ed25519*',
  '**/.npmrc',
  '**/.pypirc',
  '**/.netrc',
  '**/.git-credentials',
  '**/.aws/credentials',
  '**/.docker/config.json',
  '**/secrets/**',
  '**/*.tfstate',
  '**/*.tfstate.*',
  '**/*.kdbx',
]

const GENERATED_PATTERNS = [
  '**/node_modules/**',
  '**/vendor/**',
  '**/dist/**',
  '**/build/**',
  '**/*.min.js',
  '**/*.min.css',
  '**/*.map',
  '**/pnpm-lock.yaml',
  '**/package-lock.json',
  '**/yarn.lock',
  '**/bun.lock',
  '**/bun.lockb',
  '**/Cargo.lock',
  '**/poetry.lock',
  '**/go.sum',
  '**/*.snap',
]

export const GUIDANCE_FILES = ['AGENTS.md', 'REVIEW.md', 'CLAUDE.md']
const MAX_GUIDANCE_FILE = 16_000
const MAX_GUIDANCE_TOTAL = 48_000

const builtIns = (): Array<Exclusion> => [
  ...SECRET_PATTERNS.map((pattern) => ({
    pattern,
    source: 'built-in',
    reason: 'possible secret or credential file',
    enforced: true,
    nocase: true,
  })),
  ...GENERATED_PATTERNS.map((pattern) => ({
    pattern,
    source: 'built-in',
    reason: 'generated, vendored or lock file',
    enforced: false,
    nocase: false,
  })),
]

const validGlob = (pattern: unknown): pattern is string => {
  if (typeof pattern !== 'string' || pattern.trim() === '' || pattern.includes('\0')) {
    return false
  }
  try {
    return minimatch.makeRe(pattern.replace(/^!/, ''), { dot: true }) !== false
  } catch {
    return false
  }
}

export const matches = (path: string, pattern: string, nocase = false) =>
  minimatch(path, pattern, { dot: true, nocase }) ||
  // A pattern without a slash matches a basename anywhere, like gitignore/CodeRabbit users expect.
  (!pattern.includes('/') && minimatch(path, `**/${pattern}`, { dot: true, nocase }))

/** Why a path may not be read, searched or sent to the model, or undefined when it may. */
export const exclusionReason = (
  policy: Pick<Policy, 'exclusions' | 'includes' | 'operatorIncludes'>,
  path: string,
) => {
  for (const e of policy.exclusions) {
    if (matches(path, e.pattern, e.nocase)) {
      return `${e.reason} (${e.pattern} from ${e.source})`
    }
  }
  if (policy.includes.length > 0 && !policy.includes.some((i) => matches(path, i.pattern, true))) {
    return `not matched by any include filter (${policy.includes.map((i) => i.pattern).join(', ')})`
  }
  if (
    policy.operatorIncludes?.length &&
    !policy.operatorIncludes.some((pattern) => matches(path, pattern, true))
  ) {
    return 'not matched by repository settings path_filters'
  }
  if (path.split('/').includes('.git')) {
    return 'Git metadata'
  }
  return undefined
}

const dirOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')
const inDir = (path: string, dir: string) => dir === '' || path.startsWith(`${dir}/`)

/** Guidance applying to a path, broadest scope first so narrower guidance can take precedence. */
export const guidanceFor = (policy: Pick<Policy, 'guidance'>, path: string) =>
  policy.guidance
    .filter((g) => {
      if ('dir' in g.scope) {
        return inDir(path, g.scope.dir)
      }
      const { base, globs, exclude } = g.scope
      if (!inDir(path, base)) {
        return false
      }
      const rel = base === '' ? path : path.slice(base.length + 1)
      if (exclude.some((p) => matches(rel, p, true))) {
        return false
      }
      return globs.length === 0 || globs.some((p) => matches(rel, p, true))
    })
    .sort((a, b) => scopeDepth(a) - scopeDepth(b))

const scopeDepth = (g: Guidance) =>
  'dir' in g.scope
    ? g.scope.dir === ''
      ? 0
      : g.scope.dir.split('/').length
    : (g.scope.base === '' ? 0 : g.scope.base.split('/').length) + 0.5

type YamlValue = string | number | boolean | null | Array<YamlValue> | Yaml
interface Yaml {
  [key: string]: YamlValue
}
// Values come from `yaml`'s toJS, which only produces JSON-like data (with date/binary schemas off).
const isRecord = (v: YamlValue | undefined): v is Yaml =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const isYamlValue = (v: unknown): v is YamlValue =>
  v === null ||
  typeof v === 'string' ||
  typeof v === 'number' ||
  typeof v === 'boolean' ||
  (Array.isArray(v) && v.every(isYamlValue)) ||
  (typeof v === 'object' &&
    Object.getPrototypeOf(v) === Object.prototype &&
    Object.values(v).every(isYamlValue))

const keyPaths = (value: YamlValue | undefined, prefix = ''): Array<string> =>
  isRecord(value)
    ? Object.entries(value).flatMap(([k, v]) => {
        const path = prefix ? `${prefix}.${k}` : k
        return isRecord(v) ? keyPaths(v, path) : [path]
      })
    : []

const get = (value: YamlValue | undefined, path: string): YamlValue | undefined =>
  path
    .split('.')
    .reduce<YamlValue | undefined>((v, key) => (isRecord(v) ? v[key] : undefined), value)

interface Builder extends Policy {
  handled: Set<string>
}

const parseYamlStrict = (text: string): { value?: YamlValue; error?: string } => {
  const doc = parseDocument(text, { uniqueKeys: true, prettyErrors: false, schema: 'core' })
  if (doc.errors.length > 0) {
    return { error: doc.errors[0]?.message.split('\n')[0] ?? 'invalid YAML' }
  }
  const value: unknown = doc.toJS({ maxAliasCount: 50 })
  if (value === undefined) {
    return { value: null }
  }
  return isYamlValue(value) ? { value } : { error: 'unsupported YAML value type' }
}

const branchKey = 'reviews.auto_review.base_branches'

/** Branch names and config are untrusted. Never pass these patterns to native RegExp. */
export function branchMatcher(patterns: unknown) {
  if (!Array.isArray(patterns) || patterns.length > 32) {
    return undefined
  }
  const compiled: Array<RE2JS> = []
  let size = 0
  for (const pattern of patterns) {
    if (
      typeof pattern !== 'string' ||
      !pattern.trim() ||
      pattern.length > 256 ||
      /[\r\n]/.test(pattern)
    ) {
      return undefined
    }
    try {
      const re = RE2JS.compile(pattern)
      size += re.programSize()
      if (size > 4096) {
        return undefined
      }
      compiled.push(re)
    } catch {
      return undefined
    }
  }
  return (branch: string) => compiled.some((re) => re.test(branch))
}

const autoKey = 'reviews.auto_review'
const labelKey = `${autoKey}.labels`
const userKey = `${autoKey}.ignore_usernames`
const titleKey = `${autoKey}.ignore_title_keywords`

function filterTerms(config: Yaml, key: string): Array<string> | undefined {
  const items = get(config, key)
  if (items === undefined) {
    return []
  }
  if (
    !Array.isArray(items) ||
    items.length > 100 ||
    !items.every(
      (item): item is string =>
        typeof item === 'string' &&
        item.length <= 256 &&
        !!item.trim() &&
        (key !== labelKey || item.trim() !== '!'),
    )
  ) {
    return undefined
  }
  return items.map((item) => item.trim())
}

// Literal keywords, with word boundaries only on word-character edges.
function hasKeyword(title: string, word: string) {
  const text = title.toLowerCase()
  const keyword = word.toLowerCase()
  const left = /^\w/.test(keyword)
  const right = /\w$/.test(keyword)
  for (let i = text.indexOf(keyword); i >= 0; i = text.indexOf(keyword, i + 1)) {
    if (
      (!left || i === 0 || !/\w/.test(text.charAt(i - 1))) &&
      (!right || !/\w/.test(text.charAt(i + keyword.length)))
    ) {
      return true
    }
  }
  return false
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/
const IGNORE_COMMAND = /^@(?:rook|coderabbitai)\s+ignore$/i

/**
 * Whether a pull request description asks to skip automatic reviews: `@rook ignore` or
 * `@coderabbitai ignore` alone on a line, outside fenced or indented code. Case-insensitive like
 * other commands. Removing the line lets automatic reviews run again.
 */
export function ignoredByDescription(description: string | undefined): boolean {
  let fence: string | undefined
  for (const line of (description ?? '').split(/\r\n?|\n/)) {
    const marker = FENCE.exec(line)?.[1]
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) {
        fence = undefined
      }
      continue
    }
    if (marker) {
      fence = marker
      continue
    }
    if (!/^(?: {4}|\t)/.test(line) && IGNORE_COMMAND.test(line.trim())) {
      return true
    }
  }
  return false
}

/** Operator skip rules. Authors match exactly, keywords like `ignore_title_keywords`. */
export interface SkipRules {
  authors?: ReadonlyArray<string> | undefined
  titleKeywords?: ReadonlyArray<string> | undefined
}

/** Why the operator's own skip rules exclude a pull request, if they do. */
export function skippedBy(
  pr: Pick<PullRequest, 'author' | 'title'>,
  rules: SkipRules,
): 'author' | 'title' | undefined {
  if (rules.authors?.includes(pr.author)) {
    return 'author'
  }
  return rules.titleKeywords?.some((k) => hasKeyword(pr.title, k)) ? 'title' : undefined
}

/** A problem with operator skip rules, or undefined when they are usable. */
export function skipRulesError(rules: SkipRules): string | undefined {
  for (const [list, what] of [
    [rules.authors ?? [], 'author'],
    [rules.titleKeywords ?? [], 'title keyword'],
  ] as const) {
    if (list.length > 100) {
      return `Use at most 100 entries for each ${what} list.`
    }
    for (const item of list) {
      if (
        item.trim() !== item ||
        !item ||
        item.length > 256 ||
        /[\r\n]/.test(item) ||
        (what === 'author' && /\s/.test(item))
      ) {
        return what === 'author'
          ? 'Each author must be a GitHub login without spaces.'
          : 'Each title keyword must be one line of up to 256 characters.'
      }
    }
  }
  return undefined
}

/** Preflight before enqueueing. Only the pinned target supplies these rules.
 * Nothing in YAML can turn on a repository, publishing, forks or drafts. */
export function automaticRules(text?: string) {
  const parsed = text === undefined ? {} : parseYamlStrict(text)
  const config = parsed.value ?? {}
  if (
    parsed.error ||
    !isRecord(config) ||
    (config.version !== undefined && config.version !== 2 && config.version !== 3)
  ) {
    throw new Error('Invalid automatic review configuration')
  }
  const labels = filterTerms(config, labelKey)
  const authors = config.version === 3 ? [] : filterTerms(config, userKey)
  const keywords = config.version === 3 ? [] : filterTerms(config, titleKey)
  if (!labels || !authors || !keywords) {
    throw new Error('Invalid automatic review filters')
  }
  const included = labels.filter((l) => !l.startsWith('!'))
  const excluded = labels.filter((l) => l.startsWith('!')).map((l) => l.slice(1))
  const branches = branchMatcher(get(config, branchKey))
  const enabled = get(config, `${autoKey}.enabled`)
  const disabled = enabled !== undefined && enabled !== true && enabled !== 'true'
  // CodeRabbit: with automatic reviews off, a PR whose description contains this keyword
  // (case-sensitive) is still reviewed automatically.
  const trigger = get(config, `${autoKey}.description_keyword`)
  const keyword = typeof trigger === 'string' && trigger.trim() ? trigger.trim() : undefined
  return (
    pr: Pick<PullRequest, 'base' | 'defaultBranch' | 'author' | 'labels' | 'title'> & {
      description?: string | undefined
    },
    override?: (base: string) => boolean,
  ) => {
    if (
      (disabled && !(keyword && pr.description?.includes(keyword))) ||
      ignoredByDescription(pr.description) ||
      !pr.defaultBranch ||
      (pr.base !== pr.defaultBranch && !(override ?? branches)?.(pr.base))
    ) {
      return false
    }
    if (authors.includes(pr.author) || keywords.some((k) => hasKeyword(pr.title, k))) {
      return false
    }
    if (labels.length && !pr.labels) {
      return false
    }
    return (
      !excluded.some((l) => pr.labels?.includes(l)) &&
      (!included.length || included.some((l) => pr.labels?.includes(l)))
    )
  }
}

/** Operator path filters use the same positive/!negative grammar as CodeRabbit.
 * Invalid settings fail closed and never get echoed into diagnostics. */
export const pathFiltersError = (filters: ReadonlyArray<string>): string | undefined => {
  if (filters.length > 100) {
    return 'Use at most 100 path filters.'
  }
  for (const [index, raw] of filters.entries()) {
    const value = typeof raw === 'string' ? raw.trim() : ''
    const glob = value.startsWith('!') ? value.slice(1) : value
    if (
      value.length > 256 ||
      glob.startsWith('!') ||
      glob.startsWith('/') ||
      glob.split('/').includes('..') ||
      /[\r\n]/.test(value) ||
      !validGlob(glob)
    ) {
      return `Path filter ${index + 1} must be a relative glob of up to 256 characters, optionally prefixed with !.`
    }
  }
  return undefined
}

const applyFilters = (b: Builder, filters: unknown, key: string, source: string) => {
  if (filters === undefined || filters === null) {
    return
  }
  if (!Array.isArray(filters)) {
    b.errors.push(`${source}: ${key} must be a list of glob patterns`)
    return
  }
  const includes: Array<string> = []
  for (const raw of filters) {
    if (!validGlob(raw)) {
      b.errors.push(`${source}: ${key} contains an invalid pattern ${JSON.stringify(raw)}`)
      continue
    }
    const pattern = raw.trim()
    if (pattern.startsWith('!')) {
      b.exclusions.push({
        pattern: pattern.slice(1),
        source: `${source} ${key}`,
        reason: 'excluded by path filter',
        enforced: false,
        nocase: true,
      })
    } else {
      includes.push(pattern)
    }
  }
  for (const pattern of includes) {
    // CodeRabbit: an include that exactly matches a default exclusion removes that default only.
    const idx = b.exclusions.findIndex(
      (e) => !e.enforced && e.source === 'built-in' && e.pattern === pattern,
    )
    if (idx >= 0) {
      b.exclusions.splice(idx, 1)
      b.settings.push({ key: 'path_filters', value: `re-included ${pattern}`, source })
    } else {
      b.includes.push({ pattern, source: `${source} ${key}` })
    }
  }
}

/** CodeRabbit's default description placeholder. `@rook summary` is always accepted too. */
export const DEFAULT_SUMMARY_PLACEHOLDER = '@coderabbitai summary'
const MAX_PLACEHOLDER = 100
export const MAX_SUMMARY_INSTRUCTIONS = 2000

const applyCodeRabbit = (b: Builder, file: string, text: string, docs: Map<string, string>) => {
  const parsed = parseYamlStrict(text)
  if (parsed.error !== undefined) {
    b.errors.push(
      `${file}: cannot parse YAML (${parsed.error}), so its path filters cannot be applied`,
    )
    return
  }
  const config = parsed.value ?? {}
  if (!isRecord(config)) {
    b.errors.push(`${file}: expected a mapping at the top level`)
    return
  }
  const version = config.version
  if (version !== undefined && version !== 2 && version !== 3) {
    b.errors.push(
      `${file}: unsupported version ${JSON.stringify(version)} (Rook reads numeric 2 or 3)`,
    )
    return
  }
  const v3 = version === 3
  const source = `${file} (CodeRabbit V${v3 ? 3 : 2})`
  b.sources.push(source)
  const handled = new Set<string>(['version'])
  const setting = (key: string, path: string, allowed?: Array<string>) => {
    handled.add(path)
    const value = get(config, path)
    if (value === undefined) {
      return
    }
    if (allowed && (typeof value !== 'string' || !allowed.includes(value))) {
      b.warnings.push(
        `${source}: ignored ${path}=${JSON.stringify(value)} (expected ${allowed.join(' | ')})`,
      )
      return
    }
    if (!allowed && typeof value !== 'string' && typeof value !== 'boolean') {
      b.warnings.push(`${source}: ignored ${path} (unexpected type)`)
      return
    }
    b.settings.push({ key, value: String(value), source: `${source} ${path}` })
  }
  setting('language', 'language')
  // `chill` and `assertive` are CodeRabbit's. `quiet` is Rook's own: only critical and major.
  setting('profile', v3 ? 'reviews.behavior.profile' : 'reviews.profile', [
    'chill',
    'assertive',
    'quiet',
  ])
  setting('autoReview', 'reviews.auto_review.enabled')
  setting('descriptionKeyword', 'reviews.auto_review.description_keyword')
  setting('drafts', 'reviews.auto_review.drafts')
  setting('chatAutoReply', 'chat.auto_reply')
  for (const key of v3 ? [labelKey] : [labelKey, userKey, titleKey]) {
    handled.add(key)
    if (get(config, key) !== undefined) {
      const terms = filterTerms(config, key)
      if (terms) {
        b.settings.push({ key, value: JSON.stringify(terms), source })
      } else {
        b.warnings.push(`${source}: ${key} is invalid, so automatic reviews are blocked`)
      }
    }
  }
  handled.add(branchKey)
  const branches = get(config, branchKey)
  if (branches !== undefined) {
    if (branchMatcher(branches)) {
      b.settings.push({
        key: 'baseBranches',
        value: JSON.stringify(branches),
        source: `${source} ${branchKey}`,
      })
    } else {
      b.warnings.push(
        `${source}: ignored ${branchKey} because it is invalid, so no extra branches are selected`,
      )
    }
  }
  // Publication preferences can restrict output. Only an operator can
  // authorize PR body edits; repository YAML is never write permission.
  if (v3) {
    const path = 'reviews.output.summary.placement'
    handled.add(path)
    const value = get(config, path)
    if (value !== undefined) {
      if (value !== 'description' && value !== 'walkthrough' && value !== 'off') {
        b.warnings.push(
          `${source}: ${path} is invalid, so the pull request description stays unchanged`,
        )
        b.settings.push({ key: 'summaryPlacement', value: 'walkthrough', source })
      } else {
        b.settings.push({ key: 'summaryPlacement', value, source: `${source} ${path}` })
      }
    }
  } else {
    const enabled = 'reviews.high_level_summary'
    const location = 'reviews.high_level_summary_in_walkthrough'
    handled.add(enabled)
    handled.add(location)
    const highLevel = get(config, enabled),
      inWalkthrough = get(config, location)
    if (highLevel !== undefined || inWalkthrough !== undefined) {
      const invalid = [highLevel, inWalkthrough].some(
        (v) => v !== undefined && typeof v !== 'boolean',
      )
      if (invalid) {
        b.warnings.push(
          `${source}: summary settings must be true or false, so the pull request description stays unchanged`,
        )
      }
      b.settings.push({
        key: 'summaryPlacement',
        value:
          highLevel === false
            ? 'off'
            : invalid || inWalkthrough === true
              ? 'walkthrough'
              : 'description',
        source,
      })
    }
  }
  // The placeholder only chooses where an authorized description summary goes. Like CodeRabbit,
  // it still produces one when the summary is off, unless the summary belongs in the walkthrough.
  const placeholderKey = v3
    ? 'reviews.output.summary.placeholder'
    : 'reviews.high_level_summary_placeholder'
  handled.add(placeholderKey)
  const placeholder = get(config, placeholderKey)
  const walkthroughOnly = v3
    ? get(config, 'reviews.output.summary.placement') === 'walkthrough'
    : get(config, 'reviews.high_level_summary_in_walkthrough') === true
  if (walkthroughOnly) {
    b.settings.push({ key: 'summaryPlaceholder', value: '', source })
  } else if (placeholder !== undefined) {
    const text = typeof placeholder === 'string' ? placeholder.trim() : ''
    if (!text || text.length > MAX_PLACEHOLDER || /[\r\n]/.test(text)) {
      b.warnings.push(
        `${source}: ignored ${placeholderKey} (expected one line of at most ${MAX_PLACEHOLDER} characters)`,
      )
    } else {
      b.settings.push({
        key: 'summaryPlaceholder',
        value: text,
        source: `${source} ${placeholderKey}`,
      })
    }
  }
  // Trusted guidance for the summary text only. It never changes rules or the answer format.
  const instructionsKey = v3
    ? 'reviews.output.summary.instructions'
    : 'reviews.high_level_summary_instructions'
  handled.add(instructionsKey)
  const instructions = get(config, instructionsKey)
  if (instructions !== undefined) {
    if (typeof instructions !== 'string') {
      b.warnings.push(`${source}: ignored ${instructionsKey} (expected text)`)
    } else if (instructions.trim()) {
      const text = instructions.trim()
      if (text.length > MAX_SUMMARY_INSTRUCTIONS) {
        b.warnings.push(
          `${source}: ${instructionsKey} was cut to its first ${MAX_SUMMARY_INSTRUCTIONS} characters`,
        )
      }
      b.settings.push({
        key: 'summaryInstructions',
        value: text.slice(0, MAX_SUMMARY_INSTRUCTIONS),
        source: `${source} ${instructionsKey}`,
      })
    }
  }
  const filterKey = v3 ? 'reviews.behavior.path_filters' : 'reviews.path_filters'
  handled.add(filterKey)
  applyFilters(b, get(config, filterKey), filterKey, source)
  // Path filters under the other version's key affect access; refuse rather than guess.
  const otherFilterKey = v3 ? 'reviews.path_filters' : 'reviews.behavior.path_filters'
  if (get(config, otherFilterKey) !== undefined) {
    handled.add(otherFilterKey)
    b.errors.push(
      `${source}: ${otherFilterKey} does not apply to this version. Move it to ${filterKey}.`,
    )
  }
  if (!v3) {
    handled.add('reviews.path_instructions')
    const items = get(config, 'reviews.path_instructions')
    if (items !== undefined && !Array.isArray(items)) {
      b.warnings.push(`${source}: ignored reviews.path_instructions (expected a list)`)
    }
    for (const item of Array.isArray(items) ? items : []) {
      if (!isRecord(item) || !validGlob(item.path) || typeof item.instructions !== 'string') {
        b.warnings.push(
          `${source}: ignored a path_instructions entry without a valid path and instructions`,
        )
        continue
      }
      addGuidance(b, {
        source: `${source} path_instructions[${item.path}]`,
        scope: { globs: [item.path], exclude: [], base: '' },
        text: item.instructions,
      })
    }
  } else if (get(config, 'reviews.path_instructions') !== undefined) {
    handled.add('reviews.path_instructions')
    b.warnings.push(
      `${source}: ignored reviews.path_instructions (V3 uses .coderabbit/instructions documents)`,
    )
  }
  for (const key of keyPaths(config)) {
    if (![...handled].some((h) => key === h || key.startsWith(`${h}.`))) {
      b.warnings.push(`${source}: ignored unsupported setting ${key}`)
    }
  }
  for (const [path, body] of docs) {
    applyInstructionDoc(b, path, body)
  }
}

const globList = (v: YamlValue | undefined): Array<string> =>
  Array.isArray(v) ? v.filter(validGlob) : typeof v === 'string' ? [v] : []

const FRONTMATTER_KEYS = new Set(['id', 'name', 'paths', 'exclude', 'enabled'])

const applyInstructionDoc = (b: Builder, path: string, body: string) => {
  const base = path.slice(0, path.indexOf('.coderabbit/instructions/')).replace(/\/$/, '')
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(body)
  if (!fm) {
    b.warnings.push(`${path}: ignored instruction document without frontmatter (id is required)`)
    return
  }
  const parsed = parseYamlStrict(fm[1] ?? '')
  const meta = parsed.value
  if (parsed.error !== undefined || !isRecord(meta) || typeof meta.id !== 'string') {
    b.warnings.push(`${path}: ignored instruction document with invalid frontmatter`)
    return
  }
  const unknown = Object.keys(meta).filter((k) => !FRONTMATTER_KEYS.has(k))
  if (unknown.length > 0) {
    b.warnings.push(
      `${path}: ignored instruction document with unknown fields ${unknown.join(', ')}`,
    )
    return
  }
  if (meta.enabled === false) {
    return
  }
  addGuidance(b, {
    source: path,
    scope: { globs: globList(meta.paths), exclude: globList(meta.exclude), base },
    text: body.slice(fm[0].length),
  })
}

const ROOK_KEYS = new Set(['exclude', 'include', 'instructions', 'budget'])
const BUDGET_KEYS: ReadonlyArray<keyof Budget> = [
  'wallSeconds',
  'maxRequests',
  'maxToolCalls',
  'maxTokens',
  'maxVerifications',
  'maxFindings',
  'maxFiles',
  'maxDiffBytes',
  'maxFileDiffBytes',
  'investigators',
]

const applyRook = (b: Builder, text: string) => {
  const source = '.rook.yaml'
  const parsed = parseYamlStrict(text)
  if (parsed.error !== undefined || !isRecord(parsed.value ?? {})) {
    b.errors.push(`${source}: cannot parse (${parsed.error ?? 'expected a mapping'})`)
    return
  }
  const config: Yaml = isRecord(parsed.value) ? parsed.value : {}
  b.sources.push(source)
  for (const key of Object.keys(config)) {
    if (!ROOK_KEYS.has(key)) {
      b.errors.push(`${source}: unknown key ${key}`)
    }
  }
  if (config.exclude !== undefined) {
    if (!Array.isArray(config.exclude) || !config.exclude.every(validGlob)) {
      b.errors.push(`${source}: exclude must be a list of glob patterns`)
    } else {
      for (const pattern of config.exclude) {
        b.exclusions.push({
          pattern,
          source,
          reason: 'excluded by .rook.yaml',
          enforced: false,
          nocase: false,
        })
      }
    }
  }
  if (config.include !== undefined) {
    if (!Array.isArray(config.include) || !config.include.every(validGlob)) {
      b.errors.push(`${source}: include must be a list of glob patterns`)
    } else {
      for (const pattern of config.include) {
        b.includes.push({ pattern, source: `${source} include` })
      }
    }
  }
  if (config.instructions !== undefined) {
    const items = Array.isArray(config.instructions) ? config.instructions : [config.instructions]
    for (const item of items) {
      if (typeof item === 'string') {
        addGuidance(b, { source, scope: { dir: '' }, text: item })
      } else if (isRecord(item) && validGlob(item.path) && typeof item.text === 'string') {
        addGuidance(b, {
          source: `${source} instructions[${item.path}]`,
          scope: { globs: [item.path], exclude: [], base: '' },
          text: item.text,
        })
      } else {
        b.warnings.push(`${source}: ignored an instructions entry (expected text or {path, text})`)
      }
    }
  }
  if (config.budget !== undefined) {
    if (!isRecord(config.budget)) {
      b.errors.push(`${source}: budget must be a mapping`)
    } else {
      for (const [key, value] of Object.entries(config.budget)) {
        const k = BUDGET_KEYS.find((name) => name === key)
        if (k === undefined || typeof value !== 'number' || !(value > 0)) {
          b.errors.push(`${source}: invalid budget.${key}`)
          continue
        }
        if (value > b.budget[k]) {
          b.warnings.push(
            `${source}: ignored budget.${key}=${value} because repositories can only lower budgets`,
          )
        } else {
          b.budget[k] = Math.floor(value)
          b.settings.push({ key: `budget.${key}`, value: String(b.budget[k]), source })
        }
      }
    }
  }
}

const addGuidance = (b: Builder, g: Guidance) => {
  const text = g.text.trim()
  if (!text) {
    return
  }
  // Identical guidance from several files is included once, keeping the narrowest scope.
  const existing = b.guidance.findIndex((x) => x.text === text)
  if (existing >= 0) {
    if (scopeDepth(g) > scopeDepth(b.guidance[existing])) {
      b.guidance[existing] = { ...g, text }
    }
    return
  }
  const total = b.guidance.reduce((n, x) => n + x.text.length, 0)
  if (total + text.length > MAX_GUIDANCE_TOTAL) {
    b.warnings.push(
      `${g.source}: skipped, guidance budget of ${MAX_GUIDANCE_TOTAL} characters reached`,
    )
    return
  }
  if (text.length > MAX_GUIDANCE_FILE) {
    b.warnings.push(`${g.source}: truncated to ${MAX_GUIDANCE_FILE} characters`)
    // Mark the cut so the reviewer never treats a partial instruction file as complete.
    b.guidance.push({
      ...g,
      text: `${text.slice(0, MAX_GUIDANCE_FILE)}\n\n[Truncated by Rook: the rest of this file was not loaded.]`,
    })
  } else {
    b.guidance.push({ ...g, text })
  }
}

/** Paths whose contents the policy needs, from the trusted revision's file list. */
export const policyFiles = (paths: ReadonlyArray<string>) =>
  paths.filter((p) => {
    const name = p.slice(p.lastIndexOf('/') + 1)
    if (p === '.coderabbit.yaml' || p === '.coderabbit.yml' || p === '.rook.yaml') {
      return true
    }
    if (/(^|\/)\.coderabbit\/instructions\/.+\.md$/.test(p) && name.toLowerCase() !== 'readme.md') {
      return true
    }
    return GUIDANCE_FILES.includes(name)
  })

/**
 * Build the effective policy from the trusted revision's files.
 * `files` maps policy file paths (see `policyFiles`) to their contents.
 */
export const buildPolicy = (
  files: ReadonlyMap<string, string>,
  base: Budget = defaultBudget,
  pathFilters: ReadonlyArray<string> = [],
): Policy => {
  const b: Builder = {
    exclusions: builtIns(),
    includes: [],
    guidance: [],
    settings: [],
    budget: { ...base },
    sources: ['built-in defaults'],
    warnings: [],
    errors: [],
    handled: new Set(),
  }
  if (pathFilters.length) {
    const source = 'Repository settings: path_filters'
    b.sources.push(source)
    const error = pathFiltersError(pathFilters)
    if (error) {
      b.errors.push(error)
    } else {
      b.operatorIncludes = []
      for (const entry of pathFilters) {
        const pattern = entry.trim()
        if (pattern.startsWith('!')) {
          b.exclusions.push({
            source,
            pattern: pattern.slice(1),
            reason: 'excluded by path filter',
            nocase: true,
            enforced: true,
          })
        } else {
          b.operatorIncludes.push(pattern)
        }
      }
    }
  }
  const rabbitFile = files.has('.coderabbit.yaml')
    ? '.coderabbit.yaml'
    : files.has('.coderabbit.yml')
      ? '.coderabbit.yml'
      : undefined
  if (rabbitFile && files.has('.coderabbit.yml') && rabbitFile === '.coderabbit.yaml') {
    b.warnings.push('.coderabbit.yml ignored because .coderabbit.yaml takes precedence')
  }
  const docs = new Map([...files].filter(([p]) => p.includes('.coderabbit/instructions/')))
  if (rabbitFile) {
    applyCodeRabbit(b, rabbitFile, files.get(rabbitFile) ?? '', docs)
  } else {
    for (const [p, body] of docs) {
      applyInstructionDoc(b, p, body)
    }
  }
  if (files.has('.rook.yaml')) {
    applyRook(b, files.get('.rook.yaml') ?? '')
  }
  // Scoped AGENTS.md / REVIEW.md / CLAUDE.md, skipping any that policy excludes.
  for (const [path, body] of [...files].sort(([a], [c]) => a.localeCompare(c))) {
    const name = path.slice(path.lastIndexOf('/') + 1)
    if (!GUIDANCE_FILES.includes(name) || exclusionReason(b, path) !== undefined) {
      continue
    }
    addGuidance(b, { source: path, scope: { dir: dirOf(path) }, text: body })
  }
  const { handled: _handled, ...policy } = b
  return policy
}

/** Human-readable effective policy, optionally for one path. Never includes file contents beyond guidance. */
export const explainPolicyLines = (policy: Policy, path?: string): Array<string> => {
  const lines: Array<string> = []
  lines.push(`Sources: ${policy.sources.join(', ')}`)
  for (const e of policy.errors) {
    lines.push(`ERROR: ${e}`)
  }
  for (const w of policy.warnings) {
    lines.push(`warning: ${w}`)
  }
  for (const s of policy.settings) {
    lines.push(`setting ${s.key} = ${s.value}  [${s.source}]`)
  }
  const b = policy.budget
  lines.push(
    `budget: ${b.wallSeconds}s wall, ${b.maxRequests} requests, ${b.maxToolCalls} tool calls, ${b.maxTokens} tokens, ` +
      `${b.maxVerifications} verifications, ${b.maxFindings} findings, ${b.maxFiles} files, ${b.maxDiffBytes} diff bytes`,
  )
  const custom = policy.exclusions.filter((e) => e.source !== 'built-in')
  lines.push(`exclusions: ${policy.exclusions.length - custom.length} built-in (secrets enforced)`)
  for (const e of custom) {
    lines.push(`  exclude ${e.pattern}  [${e.source}]`)
  }
  for (const i of policy.includes) {
    lines.push(`  include ${i.pattern}  [${i.source}]`)
  }
  if (path !== undefined) {
    const reason = exclusionReason(policy, path)
    lines.push(`path ${path}: ${reason === undefined ? 'reviewable' : `excluded: ${reason}`}`)
    for (const g of guidanceFor(policy, path)) {
      lines.push(`  guidance from ${g.source}`)
    }
  } else {
    for (const g of policy.guidance) {
      lines.push(`guidance from ${g.source}`)
    }
  }
  return lines
}

/**
 * Whether Rook may answer replies in its threads without being mentioned, from CodeRabbit's
 * `chat.auto_reply` at the trusted target. Defaults to true like CodeRabbit. A file Rook can't
 * read keeps the default off, so only a mention gets an answer.
 */
export function chatAutoReply(text?: string): boolean {
  if (text === undefined) {
    return true
  }
  const parsed = parseYamlStrict(text)
  const config = parsed.value ?? {}
  if (parsed.error || !isRecord(config)) {
    return false
  }
  for (const key of ['chat.auto_reply', 'reviews.chat.auto_reply']) {
    const value = get(config, key)
    if (value === false || value === 'false') {
      return false
    }
  }
  return true
}
