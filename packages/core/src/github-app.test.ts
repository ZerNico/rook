import { describe, expect, it } from 'vitest'
import {
  appAccessList,
  appEvents,
  appPermissions,
  isGithubLogin,
  webhookReachable,
} from './github-app'

describe('GitHub App shape', () => {
  it('asks for write access and checks only when posting', () => {
    expect(appPermissions({ posting: false, webhook: false })).toEqual({
      metadata: 'read',
      contents: 'read',
      pull_requests: 'read',
    })
    expect(appPermissions({ posting: true, webhook: true })).toEqual({
      metadata: 'read',
      contents: 'write',
      pull_requests: 'write',
      issues: 'read',
      checks: 'write',
    })
    expect(appEvents({ webhook: false })).toEqual([])
    expect(appEvents({ webhook: true })).toEqual([
      'pull_request',
      'issue_comment',
      'pull_request_review_comment',
    ])
  })

  it('lists exactly what the manifest requests', () => {
    expect(appAccessList({ posting: false, webhook: false })).toEqual([
      { name: 'Repository metadata', access: 'Read' },
      { name: 'Code', access: 'Read' },
      { name: 'Pull requests', access: 'Read' },
    ])
    expect(appAccessList({ posting: true, webhook: true })).toEqual([
      { name: 'Repository metadata', access: 'Read' },
      { name: 'Code', access: 'Read and write' },
      { name: 'Pull requests', access: 'Read and write' },
      { name: 'Issues', access: 'Read' },
      { name: 'Checks', access: 'Read and write' },
      { name: 'Pushes and comments', access: 'Sent to Rook as they happen' },
    ])
  })

  it('treats only public HTTPS origins as reachable by GitHub', () => {
    expect(webhookReachable('https://rook.example.test')).toBe(true)
    for (const origin of [
      'http://rook.example.test',
      'https://localhost:3000',
      'https://app.localhost',
      'https://127.0.0.1',
      'https://[::1]:3000',
      'https://0.0.0.0',
      'not a url',
    ]) {
      expect(webhookReachable(origin), origin).toBe(false)
    }
  })

  it('accepts bare GitHub logins only', () => {
    for (const login of ['acme', 'acme-labs', 'A1', 'a'.repeat(39)]) {
      expect(isGithubLogin(login), login).toBe(true)
    }
    for (const login of [
      '',
      '-acme',
      'acme-',
      'ac--me',
      'a'.repeat(40),
      'acme/labs',
      'acme.labs',
      'https://github.com/acme',
      '../acme',
      'acme labs',
      'acme?x=1',
    ]) {
      expect(isGithubLogin(login), login).toBe(false)
    }
  })
})
