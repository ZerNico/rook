// Provider capability test with synthetic prompts only (no repository data). Each check reports
// independently so an operator sees exactly what an endpoint can and cannot do.
import type { ProviderCheck } from '@rook/core'
import { Effect, Schema } from 'effect'
import { Chat, LanguageModel, Tool, Toolkit } from 'effect/ai'
import { checkModelConfig, describeError, withModel } from './model'
import type { ModelConfig } from './model'
import { WireInt } from './wire'

const LookupCode = Tool.make('lookupCode', {
  description: 'Return the secret test code for a key.',
  parameters: Schema.Struct({ key: Schema.String }),
  success: Schema.String,
})
const TestTools = Toolkit.make(LookupCode)
const CODE = '4817'

const Answer = Schema.Struct({ answer: WireInt, unit: Schema.String })

const timed = <A>(
  name: string,
  timeoutSeconds: number,
  effect: Effect.Effect<A, unknown, LanguageModel.LanguageModel>,
  check: (a: A) => ProviderCheck,
  secret?: string,
) =>
  effect.pipe(
    Effect.map(check),
    Effect.timeoutOrElse({
      duration: timeoutSeconds * 1000,
      orElse: () =>
        Effect.succeed<ProviderCheck>({
          name,
          ok: false,
          detail: `No answer within ${timeoutSeconds}s`,
        }),
    }),
    Effect.catch((error) =>
      Effect.succeed<ProviderCheck>({ name, ok: false, detail: describeError(error, secret) }),
    ),
  )

export const testProvider = (
  config: ModelConfig,
  options: { timeoutSeconds?: number } = {},
): Effect.Effect<Array<ProviderCheck>, Error> =>
  Effect.suspend(() => {
    try {
      checkModelConfig(config)
    } catch (error) {
      return Effect.fail(new Error(describeError(error)))
    }
    const timeout = options.timeoutSeconds ?? 60
    let usageSeen = false
    let usageMissing = false
    const noteUsage = (u: {
      inputTokens: { total?: number | undefined }
      outputTokens: { total?: number | undefined }
    }) => {
      if (u.inputTokens.total !== undefined && u.outputTokens.total !== undefined) {
        usageSeen = true
      } else {
        usageMissing = true
      }
    }

    const completion = timed(
      'Chat completion',
      timeout,
      LanguageModel.generateText({ prompt: 'Reply with the single word OK.' }),
      (r) => {
        noteUsage(r.usage)
        return r.text.trim()
          ? { name: 'Chat completion', ok: true, detail: `Replied (${r.finishReason})` }
          : { name: 'Chat completion', ok: false, detail: 'Empty reply' }
      },
      config.apiKey,
    )

    const toolRoundTrip = timed(
      'Tool call round-trip',
      timeout,
      Effect.gen(function* () {
        let called = 0
        const layer = TestTools.toLayer({
          lookupCode: ({ key }) =>
            Effect.sync(
              () => (called++, key.trim().toLowerCase() === 'alpha' ? CODE : 'unknown key'),
            ),
        })
        const chat = yield* Chat.fromPrompt([
          { role: 'system', content: 'You answer using tools when asked.' },
          {
            role: 'user',
            content:
              'Call the lookupCode tool with key "alpha", then reply with only the code it returns.',
          },
        ])
        let text = ''
        for (let turn = 0; turn < 3; turn++) {
          const r = yield* chat
            .generateText({ prompt: [], toolkit: TestTools })
            .pipe(Effect.provide(layer))
          noteUsage(r.usage)
          text = r.text
          if (r.toolCalls.length === 0) {
            break
          }
        }
        return { called, text }
      }),
      ({ called, text }): ProviderCheck =>
        called === 0
          ? { name: 'Tool call round-trip', ok: false, detail: 'The model did not call the tool' }
          : text.includes(CODE)
            ? {
                name: 'Tool call round-trip',
                ok: true,
                detail: `Tool called ${called}x and result used`,
              }
            : {
                name: 'Tool call round-trip',
                ok: false,
                detail: 'Tool was called but its result was not used in the answer',
              },
      config.apiKey,
    )

    const structuredOutput = timed(
      'Structured output',
      timeout,
      LanguageModel.generateObject({
        prompt:
          'A rope is 6 meters long and another is 7 times as long. Give the length of the longer rope.',
        schema: Answer,
        objectName: 'answer',
      }),
      (r): ProviderCheck => {
        noteUsage(r.usage)
        return r.value.answer === 42
          ? { name: 'Structured output', ok: true, detail: 'Schema-valid object returned' }
          : {
              name: 'Structured output',
              ok: true,
              detail: `Schema-valid object returned (answer ${r.value.answer}, expected 42)`,
            }
      },
      config.apiKey,
    )

    return Effect.gen(function* () {
      const checks = [yield* completion, yield* toolRoundTrip, yield* structuredOutput]
      checks.push(
        usageSeen && !usageMissing
          ? { name: 'Usage reporting', ok: true, detail: 'Token usage reported on every response' }
          : usageSeen
            ? {
                name: 'Usage reporting',
                ok: false,
                detail:
                  'Some responses did not report token usage. Rook estimates the missing costs and will not continue reviews automatically.',
              }
            : {
                name: 'Usage reporting',
                ok: false,
                detail:
                  'The provider did not report token usage. Rook estimates costs and will not continue reviews automatically.',
              },
      )
      return checks
    }).pipe(withModel(config))
  })
