import { Schema as S } from 'effect'
import { describe, expect, it } from 'vitest'
import { describeIssue } from './http-access'

const message = (text: string) => ({ message: text })
const Body = S.Struct({
  name: S.String.annotate(message('must be a string')).check(
    S.isMaxLength(5, message('must be a string')),
  ),
  limit: S.optionalKey(S.NullOr(S.Int).annotate(message('must be an integer or null'))),
  secret: S.optionalKey(S.String),
  nested: S.optionalKey(S.Struct({ flag: S.Boolean })),
})

const describe_ = (input: unknown) => {
  const result = S.decodeUnknownResult(Body)(input)
  if (result._tag === 'Success') {
    throw new Error('expected a failure')
  }
  return describeIssue(result.failure.issue)
}

describe('describeIssue', () => {
  it('prefixes authored field messages with the field path', () => {
    expect(describe_({ name: 3 })).toBe('name must be a string')
    expect(describe_({ name: 'too long' })).toBe('name must be a string')
    expect(describe_({ name: 'a', limit: 1.5 })).toBe('limit must be an integer or null')
    expect(describe_({ name: 'a', limit: '1' })).toBe('limit must be an integer or null')
  })

  it('falls back to the path without an authored message', () => {
    expect(describe_({})).toBe('name is required')
    expect(describe_({ name: 'a', nested: { flag: 'x' } })).toBe('nested.flag is invalid')
    expect(describe_({ name: 'a', nested: {} })).toBe('nested.flag is required')
  })

  it('describes a non-object body without its content', () => {
    expect(describe_(undefined)).toBe('Expected a JSON object')
    expect(describe_(['sk-secret'])).toBe('Expected a JSON object')
  })

  it('never includes the rejected value', () => {
    for (const secret of [{ value: 'sk-secret-value' }, ['sk-secret-value'], 42]) {
      expect(describe_({ name: 'a', secret })).not.toContain('sk-secret')
      expect(describe_({ name: 'a', secret })).toBe('secret is invalid')
    }
  })
})
