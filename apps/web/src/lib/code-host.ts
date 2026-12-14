import type { Status } from '@rook/core'

/** Read old snapshots without forcing an operator to reconnect after upgrading. */
export function connectedHost(status?: Status) {
  const host =
    status?.host ??
    (status?.github
      ? {
          provider: 'github',
          origin: 'https://github.com',
          account: status.github.appId,
          slug: status.github.slug,
        }
      : undefined)
  if (!host) {
    return undefined
  }
  const github = host.provider === 'github' && host.origin === 'https://github.com'
  return {
    ...host,
    github,
    label: github ? 'GitHub' : host.provider,
    identity: github ? `App ID ${host.account}` : host.origin,
  }
}
