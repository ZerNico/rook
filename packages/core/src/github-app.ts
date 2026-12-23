/**
 * What a GitHub App created from Rook may do. The server builds the App manifest from these
 * functions and the browser lists the same values, so the two can't drift apart.
 */

export type AppPermission = 'metadata' | 'contents' | 'pull_requests' | 'issues' | 'checks'
export type AppAccess = 'read' | 'write'
export type AppEvent = 'pull_request' | 'issue_comment' | 'pull_request_review_comment'

export interface AppShape {
  /** Comments, a summary and a status check on pull requests. */
  posting: boolean
  /** GitHub can deliver webhooks to this Rook. */
  webhook: boolean
}

/** GitHub App `default_permissions` for a manifest. */
export function appPermissions({
  posting,
  webhook,
}: AppShape): Partial<Record<AppPermission, AppAccess>> {
  return {
    metadata: 'read',
    // GitHub only lets an App resolve its review threads with write access to code.
    contents: posting ? 'write' : 'read',
    pull_requests: posting ? 'write' : 'read',
    // Comment events need Issues: read. Rook never writes issues.
    ...(webhook ? { issues: 'read' } : null),
    ...(posting ? { checks: 'write' } : null),
  }
}

/** GitHub App `default_events`. Without a reachable webhook, Rook polls instead. */
export function appEvents({ webhook }: Pick<AppShape, 'webhook'>): Array<AppEvent> {
  return webhook ? ['pull_request', 'issue_comment', 'pull_request_review_comment'] : []
}

const PERMISSION_LABEL: Record<AppPermission, string> = {
  metadata: 'Repository metadata',
  contents: 'Code',
  pull_requests: 'Pull requests',
  issues: 'Issues',
  checks: 'Checks',
}
const PERMISSION_ORDER: ReadonlyArray<AppPermission> = [
  'metadata',
  'contents',
  'pull_requests',
  'issues',
  'checks',
]
const ACCESS_LABEL: Record<AppAccess, string> = { read: 'Read', write: 'Read and write' }

/** The App's access as plain rows, in manifest order, for showing before it is created. */
export function appAccessList(shape: AppShape): Array<{ name: string; access: string }> {
  const permissions = appPermissions(shape)
  const rows = PERMISSION_ORDER.flatMap((key) => {
    const access = permissions[key]
    return access ? [{ name: PERMISSION_LABEL[key], access: ACCESS_LABEL[access] }] : []
  })
  return appEvents(shape).length > 0
    ? [...rows, { name: 'Pushes and comments', access: 'Sent to Rook as they happen' }]
    : rows
}

const isLoopback = (hostname: string) => {
  const host = hostname.replaceAll(/^\[|\]$/g, '').toLowerCase()
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    /^127(?:\.\d{1,3}){3}$/.test(host) ||
    host === '0.0.0.0'
  )
}

/** Whether GitHub can deliver webhooks to this origin: HTTPS and not this computer. */
export function webhookReachable(origin: string): boolean {
  try {
    const url = new URL(origin)
    return url.protocol === 'https:' && !isLoopback(url.hostname)
  } catch {
    return false
  }
}

/**
 * A GitHub user or organization login: letters, digits and single hyphens, not at either end,
 * at most 39 characters. Nothing else, so a login can't change the GitHub address it goes into.
 */
export const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/

export const isGithubLogin = (value: string) => GITHUB_LOGIN.test(value)
