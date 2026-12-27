import { number, picklist, pipe, safeInteger, string, uuid } from 'valibot'
import { expect, expectTypeOf, it, vi } from 'vitest'
import { z } from 'zod'

import { tableColumns } from '@/defineTable'
import { postgresDialect, sqliteDialect } from '@/dialects'
import type { InferInsert, InferSelect } from '@/index'
import {
  QueryError,
  SchemaError,
  add,
  createDatabase,
  defineTable as valibotTable,
} from '@/index'
import { createValueMapper } from '@/query/mapping'
import type { Field } from '@/zod'
import { column, defineTable } from '@/zod'

import { createMockPostgresConnector } from './dialects/postgresNativeClientFixtures'

function factsOf(field: Field) {
  const Table = defineTable('scalars', { id: z.string(), field }, { primaryKey: 'id' })
  return tableColumns(Table).get('field')!.facts
}

const customPattern = { pattern: /^abc$/, abort: true }
const formats = [
  ['bounded', z.string().max(255), 'varchar(255)'],
  ['long', z.string().max(256), 'text'],
  ['wrapped UUID', z.uuid().nullable(), 'uuid'],
  ['version', z.string().check(z.uuidv4()), 'uuid'],
  ['GUID', z.guid(), 'uuid'],
  ['IP4', z.ipv4(), 'inet'],
  ['IP6', z.ipv6(), 'inet'],
  ['MAC', z.mac(), 'macaddr'],
  ['alternate delimiter', z.mac({ delimiter: '-' }), 'text'],
  ['date', z.iso.date(), 'date'],
  ['minute', z.iso.time({ precision: -1 }), 'time'],
  ['second', z.iso.time({ precision: 0 }), 'time'],
  ['fraction', z.iso.time({ precision: 3 }), 'text'],
  ['arbitrary precision', z.iso.time(), 'text'],
  ['UTC only', z.iso.datetime(), 'text'],
  ['zones optional', z.iso.datetime({ local: true, precision: 0 }), 'text'],
  ['offsets with unlimited precision', z.iso.datetime({ offset: true }), 'text'],
  ['custom', z.stringFormat('uuid', /^abc$/), 'text'],
  ['custom pattern', z.uuid(customPattern), 'text'],
  ['overwritten', z.uuid().overwrite(() => 'anything'), 'text'],
  ['default', z.uuid().default('anything'), 'text'],
] as const

it.each(formats)(
  'should infer only proven string formats for %s',
  (_, field, postgres) => {
    const facts = factsOf(field)
    expect(postgresDialect.schema.inferColumnType(facts)).toBe(postgres)
    expect(sqliteDialect.schema.inferColumnType(facts)).toBe('TEXT')
  },
)

it('should not probe conditional formats, transforms, range guards or defaults', () => {
  const when = vi.fn<() => boolean>(() => false)
  const convert = vi.fn<(value: string) => bigint>((value: string) => BigInt(value))
  const fallback = vi.fn<() => bigint>(() => 1n)
  const guarded = { when, abort: true }
  const optionalCheck = z.string().check(z.uuid(guarded))
  const converted = z.string().transform(convert).pipe(z.int64())
  expect(factsOf(optionalCheck).stringFormats).toEqual([])
  expect(factsOf(z.int64(guarded)).bigintConstraints).toEqual({})
  expect(factsOf(z.bigint().min(1n).max(2n, guarded)).bigintConstraints).toEqual({})
  expect(factsOf(converted.default(fallback)).bigintConstraints).toEqual({})

  expect(factsOf(converted.prefault('1')).bigintConstraints).toEqual({
    minValue: -(2n ** 63n),
    maxValue: 2n ** 63n - 1n,
  })

  for (const callback of [when, convert, fallback])
    expect(callback).not.toHaveBeenCalled()
})

it.each([
  ['number', z.number(), 'double precision', 'REAL'],
  ['safe integer', z.int(), 'bigint', 'INTEGER'],
  ['signed', z.int32(), 'integer', 'INTEGER'],
  ['unsigned', z.uint32(), 'bigint', 'INTEGER'],
  ['wide bigint', z.bigint(), 'numeric', 'BIGINT'],
  ['positive bigint', z.uint64(), 'numeric', 'BIGINT'],
  ['signed bigint', z.int64(), 'bigint', 'BIGINT'],
  ['bounded bigint', z.bigint().min(0n).max(100n), 'bigint', 'BIGINT'],
  ['date object', z.date(), 'timestamptz', 'DATETIME'],
  ['integer literal', z.literal(5), 'integer', 'INTEGER'],
  ['integer choices', z.literal([1, 2]), 'smallint', 'INTEGER'],
  ['nullable choices', z.literal([1, null]), 'smallint', 'INTEGER'],
  ['fraction', z.literal([1, 1.5]), 'double precision', 'REAL'],
  ['bigint', z.literal([1n, 2n]), 'bigint', 'BIGINT'],
  ['boolean', z.literal([true, false]), 'boolean', 'BOOLEAN'],
  ['string enum', z.enum(['open', 'closed']), 'text', 'TEXT'],
  [
    'numeric enum with reverse mapping',
    z.enum({ 0: 'zero', zero: 0, one: 1 }),
    'smallint',
    'INTEGER',
  ],
] as const)(
  'should select storage from scalar evidence for %s',
  (_, field, postgres, sqlite) => {
    const facts = factsOf(field)
    expect(postgresDialect.schema.inferColumnType(facts)).toBe(postgres)
    expect(sqliteDialect.schema.inferColumnType(facts)).toBe(sqlite)
  },
)

it('should infer the same physical types for equivalent Zod and Valibot validators', () => {
  const Valibot = valibotTable(
    'valibot',
    {
      id: pipe(string(), uuid()),
      safe: pipe(number(), safeInteger()),
      choices: picklist([1, 2]),
    },
    { primaryKey: 'id' },
  )

  const Zod = defineTable(
    'zod',
    {
      id: z.uuid(),
      safe: z.int(),
      choices: z.literal([1, 2]),
    },
    { primaryKey: 'id' },
  )

  for (const Table of [Zod, Valibot]) {
    const facts = tableColumns(Table)
    for (const [key, pg, sqlite] of [
      ['id', 'uuid', 'TEXT'],
      ['safe', 'bigint', 'INTEGER'],
      ['choices', 'smallint', 'INTEGER'],
    ] as const) {
      const columnFacts = facts.get(key)!.facts
      expect(postgresDialect.schema.inferColumnType(columnFacts)).toBe(pg)
      expect(sqliteDialect.schema.inferColumnType(columnFacts)).toBe(sqlite)
    }
  }
})

it('should drop finite evidence when a default or overwrite can change a choice', () => {
  const halve = vi.fn<(value: number) => number>((value) => value / 2)
  const choices = z.literal<readonly number[]>([1, 2])
  const options: Record<string, number> = { first: 1, second: 2 }

  for (const field of [
    choices.overwrite(halve),
    z.literal<number>(1).overwrite(halve),
    z.enum(options).overwrite(halve),
    choices.default(0.5),
  ]) {
    const facts = factsOf(field)
    expect(facts.outputKind).toBe('number')
    expect(facts.finiteEvidence).toBeUndefined()
    expect(facts.finiteValues).toBeUndefined()
    expect(facts.finiteSourceValues).toBeUndefined()
    expect(facts.singletonValue).toBeUndefined()
    expect(facts.inputSingleton).toBeUndefined()
    expect(postgresDialect.schema.inferColumnType(facts)).toBe('double precision')
    expect(sqliteDialect.schema.inferColumnType(facts)).toBe('REAL')
  }

  const wrapped = factsOf(choices.nullable().default(0.5))
  expect(wrapped.nullable).toBe(true)
  expect(wrapped.finiteValues).toBeUndefined()
  expect(factsOf(choices.prefault(1)).finiteValues).toEqual([1, 2])
  const checked = factsOf(choices.overwrite(halve).pipe(z.int()))
  expect(postgresDialect.schema.inferColumnType(checked)).toBe('bigint')
  expect(sqliteDialect.schema.inferColumnType(checked)).toBe('INTEGER')
  expect(halve).not.toHaveBeenCalled()
})

it('should retain literal and output types on wrapped scalars and reject incompatible writes', () => {
  const Rows = defineTable(
    'rows',
    {
      id: z.int64(),
      kind: z.enum(['x', 'y']),
      flag: z.literal([true, null]),
      date: z
        .string()
        .transform((value) => new Date(value))
        .pipe(z.date()),
    },
    { primaryKey: 'id' },
  )

  expectTypeOf<InferSelect<typeof Rows>>().toEqualTypeOf<{
    id: bigint
    kind: 'x' | 'y'
    flag: true | null
    date: Date
  }>()

  expectTypeOf<InferInsert<typeof Rows>>().toEqualTypeOf<{
    id: bigint
    kind: 'x' | 'y'
    flag: true | null
    date: string
  }>()

  expect(factsOf(z.literal([true, null])).nullable).toBe(true)
})

it('should require explicit storage and effective mapping in each direction for mixed choices', () => {
  const mixed = z.literal(['unknown', 1])
  expect(() =>
    // @ts-expect-error A key must use one supported scalar family.
    defineTable('bad', { id: mixed }, { primaryKey: 'id' }),
  ).toThrow(SchemaError)

  const physicalType = { postgresql: 'text', sqlite: 'TEXT' }
  const Rows = defineTable(
    'hooks',
    {
      id: z.string(),
      value: column(mixed, { physicalType, mapParam: String }),
    },
    { primaryKey: 'id' },
  )

  for (const dialect of [postgresDialect, sqliteDialect]) {
    expect(() => dialect.schema.inferColumnType(factsOf(mixed))).toThrow(SchemaError)
    expect(() => createValueMapper(dialect, {}, [Rows])).toThrow(SchemaError)
    const mapper = createValueMapper(
      dialect,
      {
        mapParamValue: () => 'client',
        mapResultValue: () => 1,
      },
      [Rows],
    )

    expect(mapper.mapParam(Rows, 'value', 1)).toBe('1')
    expect(mapper.mapResultValue(Rows, 'value', '1')).toBe(1)
  }
})

it('should enforce selected physical types and avoid unsafe numeric conversions', () => {
  const Rows = defineTable(
    'numbers',
    {
      id: z.int(),
      value: z.bigint(),
      decimal: column(z.string(), {
        physicalType: { postgresql: 'numeric', sqlite: 'TEXT' },
      }),
    },
    { primaryKey: 'id' },
  )

  const pg = createValueMapper(postgresDialect, {}, [Rows])
  const lite = createValueMapper(sqliteDialect, {}, [Rows])
  const decimal = '12345678901234567890.1200'
  for (const mapper of [pg, lite]) {
    expect(mapper.mapParam(Rows, 'decimal', decimal)).toBe(decimal)
    expect(mapper.mapResultValue(Rows, 'decimal', decimal)).toBe(decimal)
    expect(() => mapper.mapParam(Rows, 'id', 2 ** 53)).toThrow(QueryError)
    expect(() => mapper.mapResultValue(Rows, 'id', 2n ** 53n)).toThrow(QueryError)
    expect(() => mapper.mapResultValue(Rows, 'value', 2 ** 53)).toThrow(QueryError)
  }

  expect(pg.mapResultValue(Rows, 'value', '9223372036854775808.000')).toBe(2n ** 63n)
  expect(() => lite.mapParam(Rows, 'value', 2n ** 63n)).toThrow(QueryError)
  const wide = factsOf(z.literal([1n, 2n ** 63n]))
  expect(postgresDialect.schema.inferColumnType(wide)).toBe('numeric')
  expect(() => sqliteDialect.schema.inferColumnType(wide)).toThrow(SchemaError)
  for (const dialect of [postgresDialect, sqliteDialect])
    expect(() => dialect.schema.inferColumnType(factsOf(z.literal(2 ** 53)))).toThrow(
      SchemaError,
    )
})

it('should reject an incompatible override only in the selected dialect', () => {
  const Rows = defineTable(
    'overrides',
    {
      id: z.string(),
      count: column(z.number(), { physicalType: { postgresql: 'text', sqlite: 'REAL' } }),
    },
    { primaryKey: 'id' },
  )

  expect(() => createValueMapper(postgresDialect, {}, [Rows])).toThrow(SchemaError)

  expect(createValueMapper(sqliteDialect, {}, [Rows]).mapParam(Rows, 'count', 1.5)).toBe(
    1.5,
  )
})

it('should reject arithmetic on mapped or incompatible fields before invoking hooks', async () => {
  const map = vi.fn<(value: unknown) => unknown>((value: unknown) => value)
  const Rows = defineTable(
    'counts',
    {
      id: z.string(),
      count: z.int32(),
      amount: z.bigint(),
      mapped: column(z.int32(), { mapParam: map, mapResult: map }),
    },
    { primaryKey: 'id' },
  )

  const db = createDatabase({ connector: createMockPostgresConnector(), schemas: [Rows] })
  try {
    expect(() => db.update(Rows).set({ count: add(Rows.count, 0.5) })).toThrow(QueryError)
    expect(() => db.update(Rows).set({ count: add(Rows.mapped, 1) })).toThrow(QueryError)

    // @ts-expect-error Bigint columns are not number operands.
    expect(() => db.update(Rows).set({ count: add(Rows.amount, 1) })).toThrow(QueryError)
    expect(map).not.toHaveBeenCalled()
  } finally {
    await db.close()
  }
})

it.each([
  ['width', z.int32().pipe(z.number()), 'integer'],
  ['bigint', z.int64().pipe(z.bigint()), 'bigint'],
  ['choice', z.literal<readonly number[]>([1, 2]).pipe(z.number()), 'smallint'],
  [
    'narrow choice',
    z.literal<readonly number[]>([1, 2, 90000]).pipe(z.number().max(5)),
    'smallint',
  ],
  ['format', z.ipv4().pipe(z.string()), 'inet'],
  ['string length', z.string().max(20).pipe(z.string()), 'varchar(20)'],
  [
    'nested limits',
    z
      .string()
      .max(20)
      .pipe(z.string().max(30).pipe(z.string().max(10))),
    'varchar(10)',
  ],
  ['later range', z.int().pipe(z.number().min(-10).max(10)), 'smallint'],
  ['earlier range', z.number().min(-10).max(10).pipe(z.int()), 'smallint'],
  [
    'transform',
    z
      .int32()
      .transform((n) => n / 2)
      .pipe(z.number()),
    'double precision',
  ],
  ['overwrite', z.int32().pipe(z.number().overwrite((n) => n / 2)), 'double precision'],
  ['default', z.int32().pipe(z.number()).default(1.5), 'double precision'],
  [
    'codec',
    z
      .codec(z.int32(), z.number(), { decode: (n) => n / 2, encode: (n) => 2 * n })
      .nullable(),
    'double precision',
  ],
] as const)(
  'should carry only validation-preserving evidence through pipes for %s',
  (_, field, expected) => {
    expect(postgresDialect.schema.inferColumnType(factsOf(field))).toBe(expected)
  },
)

it('should discard bounds that URL normalization can invalidate', () => {
  const short = z.string().max(18)
  const normalized = z.string().check(z.url({ normalize: true }))
  for (const field of [short.check(z.url({ normalize: true })), short.pipe(normalized)]) {
    expect(field.parse('http://example.com')).toBe('http://example.com/')
    expect(factsOf(field).stringConstraints).toEqual({})
  }
})
