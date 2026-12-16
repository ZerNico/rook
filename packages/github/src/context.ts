import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { GitHubClient, defaultClientOptions } from './client'
import type { ClientOptions } from './client'
import { runGit as defaultRunGit } from './git'
import type { GitRunner } from './git'
import { anonymousTransport, octokitTransport } from './transport'
import type { Transport, TransportFactory } from './transport'
import { assertAppConfig } from './validate'
import type { AppConfig, Rec } from './validate'

export interface Deps {
  transportFactory: TransportFactory
  /** Unauthenticated requests (App manifest conversion). Tests replace this. */
  anonymousTransport: () => Pick<Transport, 'request'>
  runGit: GitRunner
  now: () => number
  sleep: (ms: number) => Promise<void>
  /** Parent for temporary snapshot directories. */
  tmpRoot: string
  /** Remote for a validated owner/name. GitHub.com only; overridden by tests. */
  remoteUrl: (owner: string, name: string) => string
  /** Value for GIT_ALLOW_PROTOCOL while fetching. Production is always `https`. */
  allowedProtocol: 'https' | 'file'
  gitTimeoutMs: number
  /** Extra command aliases such as `@rook` (the app slug and `/rook` are always accepted). */
  aliases: Array<string>
  client: Partial<ClientOptions>
}

export function defaultDeps(): Deps {
  return {
    transportFactory: octokitTransport,
    anonymousTransport: () => anonymousTransport(),
    runGit: defaultRunGit,
    now: () => Date.now(),
    sleep: defaultClientOptions.sleep,
    tmpRoot: tmpdir(),
    remoteUrl: (owner, name) => `https://github.com/${owner}/${name}.git`,
    allowedProtocol: 'https',
    gitTimeoutMs: 300_000,
    aliases: [],
    client: {},
  }
}

export interface AppRecord {
  id: number
  slug: string
  permissions: Rec
}

export interface Session {
  client: GitHubClient
  transport: Transport
  /** Short-lived memo of `GET /app` (slug and permissions change rarely). */
  app?: { at: number; value: AppRecord }
}

export class Context {
  readonly deps: Deps
  private readonly sessions = new Map<string, Session>()
  private readonly locks = new Map<string, Promise<unknown>>()

  constructor(deps: Deps) {
    this.deps = deps
  }

  session(config: AppConfig): Session {
    assertAppConfig(config)
    // Key on a digest so the private key is never used as a map key or kept twice.
    const key = `${config.appId}:${createHash('sha256').update(config.privateKey).digest('hex')}`
    let session = this.sessions.get(key)
    if (!session) {
      const transport = this.deps.transportFactory(config)
      session = {
        transport,
        client: new GitHubClient(transport, {
          now: this.deps.now,
          sleep: this.deps.sleep,
          ...this.deps.client,
        }),
      }
      this.sessions.set(key, session)
      while (this.sessions.size > 8) {
        const oldest = this.sessions.keys().next()
        if (oldest.done) {
          break
        }
        this.sessions.delete(oldest.value)
      }
    }
    return session
  }

  /** In-process mutual exclusion per key (publication for one PR must not interleave). */
  async exclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve()
    const run = previous.then(task, task)
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    this.locks.set(key, tail)
    try {
      return await run
    } finally {
      if (this.locks.get(key) === tail) {
        this.locks.delete(key)
      }
    }
  }
}
