import { Schema } from 'effect'
import { toCodecOpenAI } from 'effect/ai/OpenAiStructuredOutput'
import { describe, expect, it } from 'vitest'
import { Investigation, PartAssessment, PlainVerdict, Verdict } from '../src/prompts'
import { WireInt } from '../src/wire'

it('keeps strict local integer validation without sending unsupported bounds', () => {
  expect(Schema.toJsonSchemaDocument(WireInt).schema).toEqual({ type: 'integer' })
  expect(Schema.is(WireInt)(42)).toBe(true)
  expect(Schema.is(WireInt)(1.5)).toBe(false)
  expect(Schema.is(WireInt)(Number.MAX_SAFE_INTEGER + 1)).toBe(false)
})

// Keywords that strict structured output on OpenAI-compatible routes rejects or ignores.
const UNSUPPORTED = [
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'pattern',
  'format',
  'uniqueItems',
  'default',
]

const isNode = (value: unknown): value is object =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Problems with a schema under the strict structured output rules. */
function strictProblems(schema: unknown, at = '$'): Array<string> {
  if (Array.isArray(schema)) {
    return schema.flatMap((item, i) => strictProblems(item, `${at}[${i}]`))
  }
  if (!isNode(schema)) {
    return []
  }
  const node = new Map(Object.entries(schema))
  const problems = UNSUPPORTED.flatMap((key) => (node.has(key) ? [`${at}: ${key}`] : []))
  const properties = node.get('properties')
  if (node.get('type') === 'object' && isNode(properties)) {
    const required: unknown = node.get('required')
    const names: ReadonlyArray<unknown> = Array.isArray(required) ? required : []
    if (node.get('additionalProperties') !== false) {
      problems.push(`${at}: additionalProperties must be false`)
    }
    for (const key of Object.keys(properties)) {
      if (!names.includes(key)) {
        problems.push(`${at}.${key}: every property must be required`)
      }
    }
  }
  return [
    ...problems,
    ...[...node].flatMap(([key, value]) => strictProblems(value, `${at}.${key}`)),
  ]
}

describe('verdict wire schema', () => {
  it('passes the strict rules with and without the optional edit', () => {
    for (const schema of [Verdict, PlainVerdict]) {
      expect(strictProblems(toCodecOpenAI(schema).jsonSchema)).toEqual([])
    }
    const { codec } = toCodecOpenAI(Verdict)
    const base = { verdict: 'confirmed', reason: 'r', evidence: [] }
    expect(Schema.decodeUnknownSync(codec)({ ...base, replacement: null })).toEqual(base)
    expect(
      Schema.decodeUnknownSync(codec)({ ...base, replacement: { before: ['a'], after: ['b'] } }),
    ).toEqual({ ...base, replacement: { before: ['a'], after: ['b'] } })
  })
})

describe('final answer wire schema', () => {
  for (const [name, schema] of [
    ['Investigation', Investigation],
    ['PartAssessment', PartAssessment],
  ] as const) {
    it(`${name} passes the strict structured output rules and sends notes`, () => {
      const { jsonSchema } = toCodecOpenAI(schema)
      expect(strictProblems(jsonSchema)).toEqual([])
      const text = JSON.stringify(jsonSchema)
      expect(text).toContain('"notes"')
      for (const kind of ['feature', 'fix', 'refactor', 'docs', 'tests', 'chore']) {
        expect(text).toContain(`"${kind}"`)
      }
      expect(text).not.toContain('improvement')
    })
  }

  it('decodes answers with notes, with null notes and without notes', () => {
    const { codec } = toCodecOpenAI(Investigation)
    const decode = Schema.decodeUnknownSync(codec)
    const base = { summary: 'S', walkthrough: [], candidates: [] }
    expect(decode({ ...base, notes: [{ kind: 'fix', text: 'Fixed.' }] }).notes).toEqual([
      { kind: 'fix', text: 'Fixed.' },
    ])
    expect(decode({ ...base, notes: null }).notes).toBeUndefined()
    expect(Schema.decodeUnknownSync(Investigation)(base).notes).toBeUndefined()
    expect(() => decode({ ...base, notes: [{ kind: 'improvement', text: 'x' }] })).toThrow()
  })
})
