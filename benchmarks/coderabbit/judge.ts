// The blind judge: one plain chat completion per question against the configured provider.
// It gets no tools, and its prompts never say which review produced which text.
import { normalizeBaseUrl } from '../../packages/reviewer/src/index'
import type { ModelConfig } from '../../packages/reviewer/src/index'
import { isJsonObject as isRecord } from '../json'
import type { Judge, JudgeMessage } from './score'
import { parseMatch, parseRejected, parseValidity } from './score'

export type Fetcher = (input: string, init: RequestInit) => Promise<Response>

export interface JudgeUsage {
  requests: number
  inputTokens: number
  outputTokens: number
  /** Questions the judge could not answer in the expected format, even after one retry. */
  unparsed: number
}

const contentOf = (body: unknown) => {
  if (!isRecord(body) || !Array.isArray(body.choices)) {
    return ''
  }
  const [choice] = body.choices as Array<unknown>
  if (!isRecord(choice) || !isRecord(choice.message)) {
    return ''
  }
  return typeof choice.message.content === 'string' ? choice.message.content : ''
}

const usageOf = (body: unknown) => {
  const usage = isRecord(body) && isRecord(body.usage) ? body.usage : {}
  return {
    input: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0,
    output: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0,
  }
}

export const makeJudge = (
  model: Pick<ModelConfig, 'baseUrl' | 'model' | 'apiKey'>,
  fetcher: Fetcher = globalThis.fetch,
  maxOutputTokens = 2048,
) => {
  const usage: JudgeUsage = { requests: 0, inputTokens: 0, outputTokens: 0, unparsed: 0 }
  const url = `${normalizeBaseUrl(model.baseUrl)}/chat/completions`
  const ask = async (messages: Array<JudgeMessage>) => {
    usage.requests++
    const response = await fetcher(url, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(180_000),
      headers: {
        'content-type': 'application/json',
        ...(model.apiKey ? { authorization: `Bearer ${model.apiKey}` } : null),
      },
      body: JSON.stringify({ model: model.model, messages, max_tokens: maxOutputTokens }),
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      // Status only: a provider body can echo request fragments.
      throw new Error(`Judge request failed with status ${response.status}`)
    }
    const body: unknown = await response.json()
    const used = usageOf(body)
    usage.inputTokens += used.input
    usage.outputTokens += used.output
    return contentOf(body)
  }
  /** Ask once, and once more if the answer does not parse. */
  const twice = async <A>(
    messages: Array<JudgeMessage>,
    parse: (text: string) => A | undefined,
  ) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const parsed = parse(await ask(messages))
      if (parsed !== undefined) {
        return parsed
      }
    }
    usage.unparsed++
    return undefined
  }
  const judge: Judge = {
    match: (messages) => twice(messages, parseMatch),
    validity: (messages) => twice(messages, parseValidity),
    rejected: (messages, count) => twice(messages, (text) => parseRejected(text, count)),
  }
  return { judge, usage }
}
