import { Schema } from 'effect'
import { expect, it } from 'vitest'
import { WireInt } from '../src/wire'

it('keeps strict local integer validation without sending unsupported bounds', () => {
  expect(Schema.toJsonSchemaDocument(WireInt).schema).toEqual({ type: 'integer' })
  expect(Schema.is(WireInt)(42)).toBe(true)
  expect(Schema.is(WireInt)(1.5)).toBe(false)
  expect(Schema.is(WireInt)(Number.MAX_SAFE_INTEGER + 1)).toBe(false)
})
