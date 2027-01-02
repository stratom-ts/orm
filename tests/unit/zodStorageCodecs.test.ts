import { expect, expectTypeOf, it, vi } from 'vitest'
import { z } from 'zod'

import { postgresDialect, sqliteDialect } from '@/dialects'
import type { InferInsert, InferSelect, InferUpdate } from '@/index'
import {
  QueryError,
  SchemaError,
  StorageCodecError,
  isErrorTag,
  isStratomError,
} from '@/index'
import { createValueMapper } from '@/query/mapping'
import { validateInsertRow } from '@/query/validate'
import type { ColumnOptions, Field } from '@/zod'
import { column, defineTable, reference } from '@/zod'

class Decimal {
  constructor(readonly value: string) {}
}
const decimal = z.codec(z.string(), z.instanceof(Decimal), {
  encode: (d) => d.value,
  decode: (s) => new Decimal(s),
})

const iso = z.codec(z.iso.datetime(), z.date(), {
  encode: (d) => d.toISOString(),
  decode: (s) => new Date(s),
})

function rows<F extends Field>(value: F) {
  return defineTable('rows', { id: z.string(), value }, { primaryKey: 'id' })
}

it('should infer native and explicit storage while preserving the application types', () => {
  const Rows = defineTable(
    'prices',
    {
      id: z.int(),
      auto: decimal,
      wrapped: decimal.nullable(),
      explicit: column(decimal, { storage: decimal }),
      domain: column(z.instanceof(Decimal), { storage: decimal }),
      native: column(iso, { storage: 'native' }),
      date: iso,
      nested: z.object({ dates: z.array(iso) }),
    },
    { primaryKey: 'id' },
  )

  expectTypeOf<InferInsert<typeof Rows>['auto']>().toEqualTypeOf<string>()
  expectTypeOf<InferUpdate<typeof Rows>['domain']>().toEqualTypeOf<Decimal | undefined>()
  expectTypeOf<InferSelect<typeof Rows>['wrapped']>().toEqualTypeOf<Decimal | null>()
  expectTypeOf<InferSelect<typeof Rows>['nested']>().toEqualTypeOf<{ dates: Date[] }>()

  expect(createValueMapper(postgresDialect, {}, [Rows]).columnTypes(Rows)).toMatchObject({
    auto: 'text',
    wrapped: 'text',
    explicit: 'text',
    domain: 'text',
    native: 'timestamptz',
    date: 'text',
    nested: 'jsonb',
  })

  // @ts-expect-error The decoder returns Decimal.
  column(z.date(), { storage: decimal })
  const opts: ColumnOptions = { storage: decimal }

  // @ts-expect-error The schema's output is unknown after widening.
  column(z.date(), opts)

  // @ts-expect-error The storage encoder accepts only one of the field's values.
  column(z.enum(['a', 'b']), { storage: z.literal('a') })
})

it('should infer text for stringbool and preserve boolean storage with native', () => {
  const flag = z.stringbool()
  const Flags = defineTable(
    'flags',
    { id: z.int(), auto: flag, native: column(flag, { storage: 'native' }) },
    { primaryKey: 'id' },
  )

  const mapper = createValueMapper(postgresDialect, {}, [Flags])
  expect(mapper.columnTypes(Flags)).toMatchObject({ auto: 'text', native: 'boolean' })
  expect(mapper.mapParam(Flags, 'auto', true)).toBe('true')
  expect(mapper.mapParam(Flags, 'native', true)).toBe(true)
  expect(mapper.mapResultValue(Flags, 'native', false)).toBe(false)
})

it('should keep output mapping for a codec followed by a one-way application transform', () => {
  const timestamp = iso.transform((date) => date.getTime()).pipe(z.number())
  const Rows = rows(timestamp)
  const mapper = createValueMapper(postgresDialect, {}, [Rows])
  const value = '2026-01-01T00:00:00.000Z'
  expect(validateInsertRow(Rows, { id: 'a', value })).toEqual({
    id: 'a',
    value: Date.parse(value),
  })

  expect(mapper.mapParam(Rows, 'value', Date.parse(value))).toBe(Date.parse(value))
  expect(() => rows(column(z.number(), { storage: timestamp }))).toThrow(/bidirectional/)
})

it('should round-trip a nested readonly codec through JSON', () => {
  const Rows = rows(z.object({ at: iso.readonly() }))
  const mapper = createValueMapper(sqliteDialect, {}, [Rows])
  const at = new Date('2026-01-01T00:00:00.000Z')
  const stored = mapper.mapParam(Rows, 'value', { at })
  expect(stored).toBe(JSON.stringify({ at: at.toISOString() }))
  expect(mapper.mapResultValue(Rows, 'value', stored)).toEqual({ at })
})

it('should retain native nested issues and callback defect identity', () => {
  const fault = Object.freeze({ bad: true })
  const nested = z.object({ dates: z.array(iso) })
  const Rows = rows(nested)
  const mapper = createValueMapper(sqliteDialect, {}, [Rows])
  for (const direction of ['encode', 'decode'] as const) {
    const call = () =>
      direction === 'encode'
        ? mapper.mapParam(Rows, 'value', { dates: [false] })
        : mapper.mapResultValue(Rows, 'value', '{"dates":["invalid"]}')

    const error = (() => {
      try {
        call()
      } catch (cause) {
        return cause
      }
    })()

    expect(error).toBeInstanceOf(StorageCodecError)
    expect(isStratomError(error)).toBe(true)
    expect(isErrorTag(error, 'StorageCodecError')).toBe(true)

    expect(JSON.parse(JSON.stringify(error))).toMatchObject({
      table: 'rows',
      column: 'value',
      direction,
      issues: [{ path: ['dates', 0] }],
    })
  }

  const throws = () => {
    throw fault
  }

  const Broken = rows(z.codec(z.string(), z.string(), { encode: throws, decode: throws }))
  const mapping = createValueMapper(sqliteDialect, {}, [Broken])
  for (const action of [
    () => mapping.mapParam(Broken, 'value', 'x'),
    () => mapping.mapResultValue(Broken, 'value', 'x'),
  ]) {
    expect(action).toThrow(expect.toSatisfy((e) => e === fault))
  }
})

it('should diagnose async callbacks in each direction without running them in planning', () => {
  const decode = vi.fn<(s: string) => Promise<Date>>((s: string) =>
    Promise.resolve(new Date(s)),
  )

  const encode = vi.fn<(d: Date) => Promise<string>>((d: Date) =>
    Promise.resolve(d.toISOString()),
  )

  const field = z.object({ at: z.codec(z.string(), z.date(), { decode, encode }) })
  const Rows = rows(field)
  const mapper = createValueMapper(sqliteDialect, {}, [Rows])
  expect(decode).not.toHaveBeenCalled()
  expect(encode).not.toHaveBeenCalled()

  expect(() => mapper.mapResultValue(Rows, 'value', '{"at":"2025-01-01"}')).toThrow(
    SchemaError,
  )

  expect(() => mapper.mapParam(Rows, 'value', { at: new Date() })).toThrow(SchemaError)

  expect(() => validateInsertRow(Rows, { id: 'a', value: { at: '2025-01-01' } })).toThrow(
    SchemaError,
  )

  expect(decode).toHaveBeenCalledTimes(2)
  expect(encode).toHaveBeenCalledTimes(1)

  expect(() =>
    rows(column(z.string(), { storage: z.string().transform((s) => s) })),
  ).toThrow(/bidirectional/)
})

it('should bypass global mappings, reject conflicting hooks and retain local reference policies', () => {
  const Parent = rows(column(z.instanceof(Decimal), { storage: decimal, unique: true }))
  const Middle = defineTable(
    'middle',
    { id: z.string(), value: column(reference(Parent, 'value'), { unique: true }) },
    { primaryKey: 'id' },
  )

  const Child = defineTable(
    'child',
    {
      id: z.string(),
      value: reference(z.instanceof(Decimal), () => Middle, 'value').nullable(),
    },
    { primaryKey: 'id' },
  )

  const hook = vi.fn<(v: unknown) => unknown>()
  const mapper = createValueMapper(
    sqliteDialect,
    { mapParamValue: hook, mapResultValue: hook },
    [Child, Middle, Parent],
  )

  expect(mapper.mapParam(Child, 'value', new Decimal('2.30'))).toBe('2.30')
  expect(mapper.mapResultValue(Child, 'value', '2.30')).toEqual(new Decimal('2.30'))
  expect(mapper.mapParam(Child, 'value', null)).toBeNull()
  expect(mapper.mapResultValue(Child, 'value', null)).toBeNull()
  expect(hook).not.toHaveBeenCalled()

  for (const local of [
    column(reference(Parent, 'value'), { storage: 'native' }),
    column(reference(Parent, 'value'), { mapParam: hook }),
  ]) {
    const Conflict = defineTable(
      'conflict',
      { id: z.string(), value: local },
      { primaryKey: 'id' },
    )

    expect(() => createValueMapper(sqliteDialect, {}, [Parent, Conflict])).toThrow(
      SchemaError,
    )
  }

  const Numeric = rows(
    z.codec(z.int32(), z.number(), { encode: (n) => n, decode: (n) => n }),
  )

  const numbers = createValueMapper(postgresDialect, {}, [Numeric])
  expect(() => numbers.numericAssignmentType(Numeric, 'value')).toThrow(QueryError)

  expect(() =>
    numbers
      .resultContract({ kind: 'column', handle: Numeric, column: 'value' })
      .setContract(),
  ).toThrow(QueryError)
})

it('should reject null conversion results for required application fields', () => {
  const codec = z.codec(z.string().nullable(), z.string().nullable(), {
    encode: () => null,
    decode: () => null,
  })

  const Rows = rows(column(z.string(), { storage: codec }))
  const mapper = createValueMapper(sqliteDialect, {}, [Rows])
  expect(() => mapper.mapParam(Rows, 'value', 'x')).toThrow(StorageCodecError)
  expect(() => mapper.mapResultValue(Rows, 'value', 'x')).toThrow(StorageCodecError)
})

it('should inherit storage for an opaque lazy application validator', () => {
  const parse = (text: string) => new Decimal(text)
  const Parent = rows(
    column(z.string().transform(parse), { storage: decimal, unique: true }),
  )

  const Child = defineTable(
    'child',
    {
      id: z.string(),
      value: reference(z.string().transform(parse), () => Parent, 'value'),
    },
    { primaryKey: 'id' },
  )

  const mapper = createValueMapper(postgresDialect, {}, [Child, Parent])
  expect(mapper.mapParam(Child, 'value', new Decimal('1.2'))).toBe('1.2')
  expect(mapper.mapResultValue(Child, 'value', '1.2')).toEqual(new Decimal('1.2'))
})

it('should validate the encoded SQL type even when the client supplies both mapping overrides', () => {
  const Rows = rows(
    column(iso, { physicalType: { postgresql: 'integer', sqlite: 'INTEGER' } }),
  )

  for (const dialect of [postgresDialect, sqliteDialect])
    expect(() =>
      createValueMapper(dialect, { mapParamValue: String, mapResultValue: String }, [
        Rows,
      ]),
    ).toThrow(SchemaError)
})
