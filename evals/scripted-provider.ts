// A local, scripted OpenAI-compatible Chat Completions endpoint for offline tests. It binds to
// 127.0.0.1 on a random port, records every request body, and answers from a script function.
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'

export type Json = string | number | boolean | null | Array<Json> | { [key: string]: Json }

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content?: string | null | Array<{ type: string; text?: string }>
  tool_calls?: Array<{
    id: string
    type: 'function'
    function: { name: string; arguments: string }
  }>
  tool_call_id?: string
}

export interface ChatRequest {
  model: string
  messages: Array<ChatMessage>
  tools?: Array<{
    type: 'function'
    function: { name: string; description?: string; parameters: Json; strict?: boolean }
  }>
  tool_choice?: Json
  response_format?: { type: string; json_schema?: { name: string; schema: Json } }
  /** The reply limit the client sent with this request. */
  max_tokens?: number
}

const isRequest = (value: unknown): value is ChatRequest =>
  typeof value === 'object' &&
  value !== null &&
  'model' in value &&
  typeof value.model === 'string' &&
  'messages' in value &&
  Array.isArray(value.messages)

const parseRequest = (body: string): ChatRequest => {
  const value: unknown = JSON.parse(body)
  if (!isRequest(value)) {
    throw new Error('not a chat completion request')
  }
  return value
}

/** The last request offers only reporting tools, never repository reads. */
export const reporting = (req: ChatRequest) =>
  req.tools?.some((t) => t.function.name === 'finishReview') === true &&
  !req.tools.some((t) => t.function.name === 'readFile')

/** A scripted review emits real tool calls over the wire. Tests for missing
 * or malformed dispositions supply an explicit files value instead. */
const reviewCalls = (req: ChatRequest, review: Record<string, Json>) => {
  const { candidates, ...finish } = review
  const first = req.messages.find((m) => m.role === 'user')
  const entries = first ? [...textOf(first).matchAll(/^### File (\d+): /gm)] : []
  finish.files ??= entries.map(([, id]) => ({
    id: Number(id),
    status: 'checked',
    need: null,
    reason: null,
  }))
  return [
    ...(Array.isArray(candidates) ? candidates : []).map((c) => ({
      name: 'reportFinding',
      arguments: JSON.stringify(c),
    })),
    { name: 'finishReview', arguments: JSON.stringify(finish) },
  ]
}

export type ScriptReply =
  | { review: Record<string, Json>; usage?: Usage | null }
  // `cut` ends the reply the way a provider does when it runs into the reply limit.
  | { content: string; usage?: Usage | null; cut?: boolean }
  | {
      cut?: boolean
      toolCalls: Array<{ name: string; arguments: Record<string, Json> | string }>
      usage?: Usage | null
    }
  | { status: number; body: Json }
  | { redirect: string }
  | 'hang'

export interface Usage {
  prompt_tokens: number
  completion_tokens: number
}

export type Script = (request: ChatRequest, index: number) => ScriptReply | Promise<ScriptReply>

export interface ScriptedProvider {
  baseUrl: string
  requests: Array<ChatRequest>
  /** Raw request bodies, for asserting what never reached the provider. */
  raw: Array<string>
  headers: Array<Record<string, string | Array<string> | undefined>>
  /** Requests whose connection was closed by the client before a reply (cancellation). */
  aborted: number
  close: () => Promise<void>
}

export const textOf = (m: ChatMessage) =>
  typeof m.content === 'string'
    ? m.content
    : Array.isArray(m.content)
      ? m.content.map((c) => c.text ?? '').join('')
      : ''

const read = (req: IncomingMessage) =>
  new Promise<string>((resolve, reject) => {
    const chunks: Array<Buffer> = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })

export const startScriptedProvider = async (script: Script): Promise<ScriptedProvider> => {
  const state: Omit<ScriptedProvider, 'baseUrl' | 'close'> = {
    requests: [],
    raw: [],
    headers: [],
    aborted: 0,
  }
  let calls = 0
  let toolIds = 0
  const hanging = new Set<ServerResponse>()
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const body = await read(req)
    state.raw.push(body)
    state.headers.push(req.headers)
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res
        .writeHead(404, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { message: 'not found' } }))
      return
    }
    const request = parseRequest(body)
    state.requests.push(request)
    let reply: ScriptReply
    try {
      reply = await script(request, calls++)
    } catch (error) {
      res
        .writeHead(500, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { message: String(error) } }))
      return
    }
    if (reply === 'hang') {
      hanging.add(res)
      res.on('close', () => {
        if (hanging.delete(res)) {
          state.aborted++
        }
      })
      return
    }
    if ('redirect' in reply) {
      res.writeHead(307, { location: reply.redirect }).end()
      return
    }
    if ('status' in reply) {
      res
        .writeHead(reply.status, { 'content-type': 'application/json' })
        .end(JSON.stringify(reply.body))
      return
    }
    if ('review' in reply) {
      reply = { toolCalls: reviewCalls(request, reply.review), usage: reply.usage }
    }
    const usage =
      reply.usage === undefined ? { prompt_tokens: 100, completion_tokens: 20 } : reply.usage
    const message =
      'toolCalls' in reply
        ? {
            role: 'assistant',
            content: null,
            tool_calls: reply.toolCalls.map((c) => ({
              id: `call_${++toolIds}`,
              type: 'function',
              function: {
                name: c.name,
                arguments:
                  typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments),
              },
            })),
          }
        : { role: 'assistant', content: reply.content }
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        id: `chatcmpl_${calls}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: request.model,
        choices: [
          {
            index: 0,
            message,
            finish_reason: reply.cut ? 'length' : 'toolCalls' in reply ? 'tool_calls' : 'stop',
          },
        ],
        ...(usage === null
          ? null
          : { usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens } }),
      }),
    )
  }
  const server = createServer((req, res) => {
    void handle(req, res)
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('provider did not bind a port')
  }
  const { port } = address
  return {
    get requests() {
      return state.requests
    },
    get raw() {
      return state.raw
    },
    get headers() {
      return state.headers
    },
    get aborted() {
      return state.aborted
    },
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const res of hanging) {
          res.destroy()
        }
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
