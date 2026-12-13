import { Schema } from 'effect'
import { vi } from 'vitest'

/** Minimal browser APIs jsdom lacks, shared by component and app tests. */
export function installBrowserStubs(options: { desktop?: boolean; wide?: boolean } = {}) {
  const { desktop = true, wide = false } = options
  vi.stubGlobal('matchMedia', (query: string) => {
    const min = /min-width:\s*(\d+)px/.exec(query)?.[1]
    const width = wide ? 1600 : desktop ? 1000 : 400
    const matches = min ? width >= Number(min) : false
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }
  })
  Object.defineProperty(window, 'matchMedia', { value: globalThis.matchMedia, configurable: true })
  window.scrollTo = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
}

export class FakeEventSource {
  static instances: Array<FakeEventSource> = []
  static CONNECTING = 0
  static OPEN = 1
  static CLOSED = 2
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: ((e: MessageEvent<string>) => void) | null = null
  onerror: (() => void) | null = null
  constructor(public url: string) {
    FakeEventSource.instances.push(this)
  }
  close() {
    this.readyState = 2
  }
  open() {
    this.readyState = 1
    this.onopen?.()
  }
  emit(id: number, data: unknown) {
    this.onmessage?.(
      new MessageEvent('message', { data: JSON.stringify(data), lastEventId: String(id) }),
    )
  }
  fail(closed = false) {
    this.readyState = closed ? 2 : 0
    this.onerror?.()
  }
}

export function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** The path and query of a fetch input; the Effect client passes an absolute same-origin URL. */
export function requestUrl(input: RequestInfo | URL) {
  const url = new URL(String(input), 'http://localhost')
  return `${url.pathname}${url.search}`
}

/**
 * The JSON body a client sent, decoded with the contract schema the caller expects, whether it
 * was serialised to a string or to bytes.
 */
export function requestBody<T>(
  init: RequestInit | undefined,
  schema: Schema.Decoder<T>,
): T | undefined {
  const body = init?.body
  if (body === undefined || body === null) {
    return undefined
  }
  const text =
    typeof body === 'string'
      ? body
      : ArrayBuffer.isView(body)
        ? new TextDecoder().decode(body)
        : undefined
  if (text === undefined) {
    throw new Error('Unsupported request body in a test stub')
  }
  return Schema.decodeUnknownSync(Schema.fromJsonString(schema))(text)
}
