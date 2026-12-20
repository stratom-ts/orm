import {
  exactOptional,
  nonNullable,
  nonNullish,
  nonOptional,
  nullable,
  nullish,
  object,
  optional,
  pipe,
  string,
  toNumber,
  undefinedable,
} from 'valibot'
import { expect, expectTypeOf, it, vi } from 'vitest'

import type { InferInsert, InferSelect, InferUpdate } from '@/index'
import { column, defineTable, getColumnMetadata, unwrapDeep } from '@/index'
import { extractStorageFacts } from '@/schemas/valibot'

const payload = pipe(object({ label: string() }), column({ readonly: true }))
const fallback = { label: 'default' }
const fields = {
  optional: optional(payload, fallback),
  exactOptional: exactOptional(payload, fallback),
  undefinedable: undefinedable(payload),
  nullable: nullable(payload),
  nullish: nullish(payload),
  nonOptional: nonOptional(nullish(payload)),
  nonNullable: nonNullable(nullish(payload)),
  nonNullish: nonNullish(nullish(payload)),
}

it('should retain readonly metadata and the JSON column fingerprint through every wrapper', () => {
  const fingerprint = extractStorageFacts(payload).jsonOutputFingerprint
  expect(fingerprint).toBeDefined()

  for (const [name, schema] of Object.entries(fields)) {
    expect(unwrapDeep(schema)).toBe(payload)
    expect(getColumnMetadata(schema)?.readonly).toBe(true)

    expect(extractStorageFacts(schema), name).toMatchObject({
      jsonOutputFingerprint: fingerprint,
      nullable: ['nullable', 'nullish', 'nonOptional'].includes(name),
      omitOnInsert: ['optional', 'exactOptional', 'nullish'].includes(name),
      allowsUndefined: [
        'optional',
        'exactOptional',
        'undefinedable',
        'nullish',
        'nonNullable',
      ].includes(name),
      outputMayBeUndefined: ['undefinedable', 'nullish', 'nonNullable'].includes(name),
    })
  }
})

it('should infer insert, update and select views for every wrapped readonly column', () => {
  const Wrapped = defineTable(
    'wrapped',
    { id: string(), ...fields },
    { primaryKey: 'id' },
  )

  type Payload = { label: string }
  expectTypeOf<InferUpdate<typeof Wrapped>>().toEqualTypeOf<{ id?: string }>()

  expectTypeOf<InferInsert<typeof Wrapped>>().toEqualTypeOf<{
    id: string
    optional?: Payload
    exactOptional?: Payload
    undefinedable: Payload
    nullable: Payload | null
    nullish?: Payload | null
    nonOptional: Payload | null
    nonNullable: Payload
    nonNullish: Payload
  }>()

  expectTypeOf<InferSelect<typeof Wrapped>>().toEqualTypeOf<{
    id: string
    optional: Payload
    exactOptional: Payload
    undefinedable: Payload
    nullable: Payload | null
    nullish: Payload | null
    nonOptional: Payload | null
    nonNullable: Payload
    nonNullish: Payload
  }>()
})

it('should preserve nested JSON alternatives and leave factory outputs unknown', () => {
  const factory = vi.fn<() => string>(() => 'fallback')
  const payload = object({
    nullable: nonOptional(nullish(string())),
    undefinedable: nonNullable(nullish(string())),
    required: nonNullish(nullish(string())),
  })

  const equivalent = object({
    nullable: nullable(string()),
    undefinedable: undefinedable(string()),
    required: string(),
  })

  const fingerprint = extractStorageFacts(payload).jsonOutputFingerprint
  expect(fingerprint).toBeDefined()
  expect(fingerprint).toBe(extractStorageFacts(equivalent).jsonOutputFingerprint)
  const required = object({
    nullable: string(),
    undefinedable: string(),
    required: string(),
  })

  expect(fingerprint).not.toBe(extractStorageFacts(required).jsonOutputFingerprint)

  const Nested = defineTable('nested', { id: string(), payload }, { primaryKey: 'id' })
  expectTypeOf<InferSelect<typeof Nested>['payload']>().toEqualTypeOf<{
    nullable: string | null
    undefinedable: string | undefined
    required: string
  }>()

  const opaque = object({ value: nullable(optional(string(), factory)) })
  expect(extractStorageFacts(opaque).jsonOutputFingerprint).toBeUndefined()
  expect(factory).not.toHaveBeenCalled()
})

it('should distinguish schema and database defaults under nested wrappers on a conversion', () => {
  const factory = vi.fn<() => string>(() => '1')
  const databaseDefault = { kind: 'literal', value: 2 } as const
  const converted = pipe(string(), toNumber(), column({ databaseDefault }))
  const value = nonOptional(optional(converted, factory))
  const Converted = defineTable(
    'converted',
    { id: string(), value },
    { primaryKey: 'id' },
  )

  expect(getColumnMetadata(unwrapDeep(value))?.databaseDefault).toEqual(databaseDefault)

  expect(extractStorageFacts(value)).toMatchObject({
    outputKind: 'number',
    omitOnInsert: false,
    allowsUndefined: false,
    outputMayBeUndefined: false,
    schemaDefault: { kind: 'factory' },
  })

  expect(factory).not.toHaveBeenCalled()

  expectTypeOf<InferInsert<typeof Converted>>().toEqualTypeOf<{
    id: string
    value?: string
  }>()

  expectTypeOf<InferUpdate<typeof Converted>>().toEqualTypeOf<{
    id?: string
    value?: string
  }>()

  expectTypeOf<InferSelect<typeof Converted>>().toEqualTypeOf<{
    id: string
    value: number
  }>()
})
