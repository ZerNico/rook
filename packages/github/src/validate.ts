import type { PullRequest, Repository } from '@rook/core'
import { GitHubError } from './errors'

export interface AppConfig {
  appId: string
  privateKey: string
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const REPO = /^[A-Za-z0-9._-]{1,100}$/
const SHA = /^[0-9a-f]{40}$/
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const SLUG = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})$/

function invalid(message: string): never {
  throw new GitHubError('invalid_input', message)
}

export function assertAppConfig(config: AppConfig): void {
  // Never echo the values: they are credentials.
  if (typeof config !== 'object' || config === null) {
    invalid('GitHub App config is required')
  }
  if (typeof config.appId !== 'string' || !/^[1-9][0-9]{0,15}$/.test(config.appId)) {
    invalid('GitHub App id must be a numeric string')
  }
  const key = config.privateKey
  if (
    typeof key !== 'string' ||
    key.length > 16_384 ||
    !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(key) ||
    !/-----END [A-Z ]*PRIVATE KEY-----/.test(key)
  ) {
    invalid('GitHub App private key must be a PEM private key')
  }
}

export function parseFullName(fullName: unknown): { owner: string; name: string } {
  if (typeof fullName !== 'string') {
    invalid('Repository name must be a string')
  }
  const parts = fullName.split('/')
  const [owner, name] = parts
  if (
    parts.length !== 2 ||
    !OWNER.test(owner) ||
    !REPO.test(name) ||
    name === '.' ||
    name === '..' ||
    name.toLowerCase().endsWith('.git')
  ) {
    invalid('Repository name must be owner/name')
  }
  return { owner, name }
}

export function parseRepositoryId(id: unknown): number {
  if (typeof id !== 'string' || !/^[1-9][0-9]{0,15}$/.test(id)) {
    invalid('Repository id must be a numeric string')
  }
  const n = Number(id)
  if (!Number.isSafeInteger(n)) {
    invalid('Repository id must be a numeric string')
  }
  return n
}

export function assertPositiveInt(value: unknown, what: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    invalid(`${what} must be a positive integer`)
  }
}

export function assertSha(value: unknown, what: string): asserts value is string {
  if (typeof value !== 'string' || !SHA.test(value)) {
    invalid(`${what} must be a full lowercase 40-character commit SHA`)
  }
}

export function isLogin(value: unknown): value is string {
  return typeof value === 'string' && LOGIN.test(value)
}

export function isSlug(value: unknown): value is string {
  return typeof value === 'string' && SLUG.test(value)
}

export interface CheckedRepo {
  owner: string
  name: string
  repositoryId: number
  installationId: number
}

export function checkRepository(repo: Repository): CheckedRepo {
  if (typeof repo !== 'object' || repo === null) {
    invalid('Repository is required')
  }
  const { owner, name } = parseFullName(repo.fullName)
  assertPositiveInt(repo.installationId, 'Installation id')
  return {
    owner,
    name,
    repositoryId: parseRepositoryId(repo.id),
    installationId: repo.installationId,
  }
}

export function checkPullRequest(pr: PullRequest): void {
  if (typeof pr !== 'object' || pr === null) {
    invalid('Pull request is required')
  }
  assertPositiveInt(pr.number, 'Pull request number')
  assertSha(pr.headSha, 'Head SHA')
  assertSha(pr.baseSha, 'Base SHA')
}

// Defensive accessors for GitHub payloads (never trust the shape of a response).

// Untrusted JSON enters here and is narrowed field by field with rec/str/int below.
// eslint-disable-next-line quality/no-unsafe-dictionary-type -- parse boundary for external payloads
export type Rec = Record<string, unknown>

export function isRec(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function rec(value: unknown, what: string): Rec {
  if (!isRec(value)) {
    throw new GitHubError('invalid_response', `Unexpected GitHub response: ${what}`)
  }
  return value
}

export function recs(value: unknown, what: string): Array<Rec> {
  if (!Array.isArray(value)) {
    throw new GitHubError('invalid_response', `Unexpected GitHub response: ${what}`)
  }
  return value.map((item) => rec(item, what))
}

export function str(value: unknown, what: string): string {
  if (typeof value !== 'string') {
    throw new GitHubError('invalid_response', `Unexpected GitHub response: ${what}`)
  }
  return value
}

export function int(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new GitHubError('invalid_response', `Unexpected GitHub response: ${what}`)
  }
  return value
}

export function optRec(value: unknown): Rec | undefined {
  return isRec(value) ? value : undefined
}

export function optStr(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}
