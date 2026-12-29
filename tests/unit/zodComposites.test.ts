import { expect, expectTypeOf, it, vi } from 'vitest'
import { z } from 'zod'

import { tableColumns } from '@/defineTable'
import { postgresDialect, sqliteDialect } from '@/dialects'
import type { InferInsert, InferSelect, InferUpdate } from '@/index'
import { QueryError, SchemaError, ValidationError } from '@/index'
import { createTableBuilder } from '@/query'
import { createValueMapper } from '@/query/mapping'
import { validateInsertRow, validateUpdatePatch } from '@/query/validate'
import type { Field } from '@/zod'
import { column, defineTable } from '@/zod'

function rows<S extends Field>(field: S) {
  return defineTable('rows', { id: z.string(), field }, { primaryKey: 'id' })
}

function factsOf(field: Field) {
  return tableColumns(rows(field)).get('field')!.facts
}

const payload = z.object({
  entries: z.array(z.object({ name: z.string(), label: z.string().nullable() })),
})

const Rows = defineTable(
  'rows',
  {
    id: z.string(),
    data: z.union([payload, z.null()]),
    labels: z.union([
      z.array(column(z.string(), { readonly: true })).optional(),
      z.null(),
    ]),
    changed: z
      .string()
      .transform((text) => ({ text }))
      .pipe(z.object({ text: z.string() })),
  },
  { primaryKey: 'id' },
)

it('should separate structured output, SQL NULL and optional input', () => {
  type Data = { entries: { name: string; label: string | null }[] }

  expectTypeOf<InferInsert<typeof Rows>>().toEqualTypeOf<{
    id: string
    data: Data | null
    labels?: string[] | null
    changed: string
  }>()

  expectTypeOf<InferSelect<typeof Rows>>().toEqualTypeOf<{
    id: string
    data: Data | null
    labels: string[] | null
    changed: { text: string }
  }>()

  expectTypeOf<InferUpdate<typeof Rows>>().toEqualTypeOf<{
    id?: string
    data?: Data | null
    labels?: string[] | null
    changed?: string
  }>()

  expect(validateInsertRow(Rows, { id: 'one', data: null, changed: 'ok' })).toEqual({
    id: 'one',
    data: null,
    changed: { text: 'ok' },
  })

  expect(() => validateInsertRow(Rows, { id: 'a', changed: 'ok' })).toThrow(
    ValidationError,
  )

  expect(() =>
    validateUpdatePatch(rows(payload), {
      field: { entries: [{ label: null, name: 1 }] },
    }),
  ).toThrow(/field.entries.0.name/)

  expect(tableColumns(Rows).get('data')?.facts).toMatchObject({
    nullable: true,
    jsonShape: 'object',
  })

  expect(factsOf(payload).nullable).toBe(false)
  for (const dialect of [postgresDialect, sqliteDialect])
    expect(() => createValueMapper(dialect, {}, [Rows])).not.toThrow()
})

it.each([
  ['nested object', payload, 'jsonb', 'JSON'],
  [
    'intersection',
    z.intersection(z.object({ a: z.string() }), z.object({ b: z.number() })),
    'jsonb',
    'JSON',
  ],
  [
    'nullable object',
    z.union([z.object({ x: z.number() }).nullish(), z.object({ y: z.string() })]),
    'jsonb',
    'JSON',
  ],
  [
    'record',
    z.record(z.string(), z.tuple([z.number(), z.string().nullable()])),
    'jsonb',
    'JSON',
  ],
  ['array', z.array(z.union([z.string(), z.number(), z.null()])), 'jsonb', 'JSON'],
  ['strict', z.strictObject({ note: z.string().optional() }), 'jsonb', 'JSON'],
  ['length', z.union([z.string().max(8), z.string().max(20)]), 'varchar(20)', 'TEXT'],
  ['width', z.union([z.int32(), z.int()]), 'bigint', 'INTEGER'],
  [
    'scalar intersection',
    z.intersection(z.int32(), z.number().min(-100).max(100)),
    'smallint',
    'INTEGER',
  ],
  ['numeric promotion', z.union([z.number(), z.int()]), 'double precision', 'REAL'],
  [
    'narrowed choices',
    z
      .union([z.literal<readonly number[]>([1, 2]), z.literal(90000)])
      .pipe(z.number().max(100)),
    'smallint',
    'INTEGER',
  ],
  [
    'later bound',
    z.union([z.int(), z.int32()]).pipe(z.number().min(1).max(10)),
    'smallint',
    'INTEGER',
  ],
  ['nullable time', z.union([z.iso.time({ precision: 0 }), z.null()]), 'time', 'TEXT'],
] as const)('should preserve the proven representation for %s', (_, schema, pg, lite) => {
  const facts = factsOf(schema)
  expect(postgresDialect.schema.inferColumnType(facts)).toBe(pg)
  expect(sqliteDialect.schema.inferColumnType(facts)).toBe(lite)
})

it('should retain proven finite members and distinguish object and array defaults', () => {
  const finite = z
    .union([z.literal<readonly number[]>([1, 2]), z.literal(90000)])
    .pipe(z.number().max(100))

  expect(factsOf(finite).finiteValues).toEqual([1, 2])
  expect(factsOf(z.array(z.string())).defaultJsonShape).toBe('array')
  expect(factsOf(z.union([payload, z.array(z.string())])).jsonShape).toBe('mixed')
  const tuple = z.tuple([z.number(), z.string()])
  expect(factsOf(tuple).jsonOutputFingerprint).not.toBe(
    factsOf(z.tuple([z.string(), z.number()])).jsonOutputFingerprint,
  )

  expect(factsOf(z.object({ x: z.string() })).jsonOutputFingerprint).not.toBe(
    factsOf(z.object({ x: z.string().optional() })).jsonOutputFingerprint,
  )
})

const physicalType = { postgresql: 'text', sqlite: 'TEXT' }

it.each([
  ['nested Date', z.object({ bad: z.date() })],
  ['bigint', z.array(z.bigint())],
  ['undefined slot', z.tuple([z.string().optional()])],
  ['loose', z.looseObject({ ok: z.string() })],
  ['unknown', z.record(z.string(), z.unknown())],
  ['symbol key', z.record(z.symbol(), z.string())],
  ['nested transform', z.object({ x: z.string().transform(Number) })],
  ['union', z.union([payload, z.object({ date: z.date() })])],
  ['incompatible', z.union([z.string(), z.date()])],
  ['different families', z.union([z.number(), z.bigint()])],
] as const)(
  'should require explicit storage and both mapping directions for %s',
  (_, field) => {
    const mapParam = vi.fn<(value: unknown) => unknown>((value: unknown) => value)
    const mapResult = vi.fn<(value: unknown) => unknown>((value: unknown) => value)
    const explicit = rows(column(field, { physicalType, mapParam }))
    for (const dialect of [postgresDialect, sqliteDialect]) {
      expect(() => createValueMapper(dialect, {}, [rows(field)])).toThrow(SchemaError)
      expect(() => createValueMapper(dialect, {}, [explicit])).toThrow(SchemaError)

      expect(() =>
        createValueMapper(dialect, { mapResultValue: mapResult }, [explicit]),
      ).not.toThrow()
    }

    expect(mapParam).not.toHaveBeenCalled()
    expect(mapResult).not.toHaveBeenCalled()
  },
)

it('should use final output evidence without executing conversions or probing defaults', () => {
  const convert = vi.fn<(text: string) => { text: string }>((text: string) => ({ text }))
  const fallback = vi.fn<() => string>(() => 'x')
  const opaque = z.string().transform(convert)
  const known = opaque.pipe(z.object({ text: z.string() }))
  expect(factsOf(z.object({ nested: known.prefault(fallback) })).outputKind).toBe('json')
  const Bare = rows(column(opaque, { physicalType }))
  const Mapped = rows(
    column(opaque, {
      physicalType,
      mapParam: JSON.stringify,
      mapResult: (v) => JSON.parse(String(v)) as unknown,
    }),
  )

  for (const dialect of [postgresDialect, sqliteDialect]) {
    expect(() => createValueMapper(dialect, {}, [Bare])).toThrow(SchemaError)
    expect(() => createValueMapper(dialect, {}, [Mapped])).not.toThrow()
  }

  expect(convert).not.toHaveBeenCalled()
  expect(fallback).not.toHaveBeenCalled()
})

it('should stop recursive or unbounded shape analysis without reading getters', () => {
  const lazy = vi.fn<() => z.ZodString>(() => z.string())
  const getter = vi.fn<() => z.ZodString>(() => z.string())
  const object = z.object({
    get field() {
      return getter()
    },
  })

  expect(() => defineTable('bad', object, { primaryKey: 'field' })).toThrow(SchemaError)
  expect(factsOf(object).jsonOutputCompatible).toBe(false)
  expect(factsOf(z.array(z.lazy(lazy))).jsonOutputCompatible).toBe(false)
  expect(() => rows(z.union([z.string(), z.lazy(lazy)]))).toThrow(SchemaError)
  expect(getter).not.toHaveBeenCalled()
  expect(lazy).not.toHaveBeenCalled()

  let deep: z.ZodType = z.number()
  for (let i = 0; i < 50; i++) deep = z.array(deep)
  expect(factsOf(z.array(deep)).jsonOutputFingerprint!.length).toBeLessThan(2000)
  let graph: z.ZodType = z.string()
  for (let i = 0; i < 20; i++) graph = z.object({ a: graph, b: graph })
  expect(factsOf(z.array(graph)).jsonOutputCompatible).toBe(false)
})

it('should reject JSON numbers that change during built-in mapping', () => {
  for (const [field, value] of [
    [z.object({ value: z.number() }), { value: -0 }],
    [z.object({ value: z.number().overwrite(() => NaN) }), { value: 1 }],
    [z.array(z.number().default(Infinity)), [undefined]],
  ] as const) {
    const Rows = rows(field)
    const input = validateInsertRow(Rows, { id: 'x', field: value })
    for (const dialect of [postgresDialect, sqliteDialect]) {
      const mapper = createValueMapper(dialect, {}, [Rows])
      expect(() => mapper.mapParam(Rows, 'field', input.field)).toThrow(QueryError)
    }
  }
})

it('should preserve omitted properties and reject present undefined or hidden data', () => {
  const child = z.object({ child: z.string().optional() })
  const Plain = rows(child)
  const Hidden = rows(
    child.overwrite((value) => Object.defineProperty(value, 'secret', { value: 1 })),
  )

  const omitted = validateInsertRow(Plain, { id: 'a', field: {} })
  const explicit = validateInsertRow(Plain, { id: 'b', field: { child: undefined } })
  const hidden = validateInsertRow(Hidden, { id: 'c', field: {} })
  expect(explicit.field).toHaveProperty('child', undefined)

  for (const dialect of [postgresDialect, sqliteDialect]) {
    const map = createValueMapper(dialect, {}, [Plain])
    expect(() => map.mapParam(Plain, 'field', omitted.field)).not.toThrow()
    expect(() => map.mapParam(Plain, 'field', explicit.field)).toThrow(QueryError)
    const hiddenMap = createValueMapper(dialect, {}, [Hidden])
    expect(() => hiddenMap.mapParam(Hidden, 'field', hidden.field)).toThrow(QueryError)
  }
})

it('should require a value source when the first matching union option omits the column', () => {
  const optional = z.string().optional()
  const fallback = z.string().default('x')
  const field = z.union([z.string(), optional, fallback])
  expect(() => rows(field)).toThrow(SchemaError)
  const supplied = rows(z.union([fallback, optional]))
  expect(validateInsertRow(supplied, { id: 'x' })).toEqual({ id: 'x', field: 'x' })
  const omitted = rows(
    column(field, { databaseDefault: { kind: 'literal', value: 'y' } }),
  )

  expect(validateInsertRow(omitted, { id: 'x' })).toEqual({ id: 'x' })
})

it('should require explicit PostgreSQL text storage for mixed text and native UUID branches', () => {
  const field = z.union([z.literal('550e8400-e29b-41d4-a716-446655440000'), z.uuid()])
  expect(() => createValueMapper(postgresDialect, {}, [rows(field)])).toThrow(SchemaError)
  const Table = rows(column(field, { physicalType: { postgresql: 'text' } }))
  const map = createValueMapper(postgresDialect, {}, [Table])
  expect(map.columnTypes(Table).field).toBe('text')
  expect(sqliteDialect.schema.inferColumnType(factsOf(field))).toBe('TEXT')
})

it('should allow set operations over equivalent finite records, disjoint intersections and objects', () => {
  const Flat = defineTable(
    'flat',
    { id: z.string(), data: z.object({ a: z.number(), b: z.number() }) },
    { primaryKey: 'id' },
  )

  const Joint = defineTable(
    'joint',
    {
      id: z.string(),
      data: z.object({ b: z.number() }).and(z.object({ a: z.number() })),
    },
    { primaryKey: 'id' },
  )

  const Entries = defineTable(
    'entries',
    { id: z.string(), data: z.record(z.enum(['b', 'a']), z.number()).nullable() },
    { primaryKey: 'id' },
  )

  for (const dialect of [postgresDialect, sqliteDialect]) {
    const tables = [Flat, Joint, Entries]
    const query = dialect.query.resolve(tables)
    const mapper = createValueMapper(dialect, {}, tables, query)
    const executor = {
      execute: vi.fn<() => Promise<unknown[]>>(),
      run: vi.fn<() => Promise<number>>(),
    }

    const options = { dialect, query, mapper, executor }
    const flat = createTableBuilder({ handle: Flat, ...options })
    const joint = createTableBuilder({ handle: Joint, ...options })
    const entries = createTableBuilder({ handle: Entries, ...options })
    const chain = flat.unionAll(joint).unionAll(entries)
    const nullableFirst = flat.unionAll(entries).unionAll(joint)
    expect(() => chain.compile()).not.toThrow()

    type Data = { a: number; b: number }
    type Rows = Promise<{ id: string; data: Data | null }[]>
    expectTypeOf<ReturnType<typeof chain.execute>>().toEqualTypeOf<Rows>()
    expectTypeOf<ReturnType<typeof nullableFirst.execute>>().toEqualTypeOf<Rows>()
  }
})

it('should keep distinct record and literal output contracts', () => {
  const keys = z.enum(['a', 'b'])
  const choice = z.literal<readonly number[]>([1, 2])

  expect(factsOf(z.record(keys, z.string())).jsonOutputFingerprint).not.toBe(
    factsOf(z.partialRecord(keys, z.string())).jsonOutputFingerprint,
  )

  const flat = z.object({ a: z.string() })
  expect(factsOf(z.record(z.literal('a'), z.string())).jsonOutputFingerprint).toBe(
    factsOf(flat).jsonOutputFingerprint,
  )

  for (const different of [
    z.record(z.string().pipe(z.literal('a')), z.string()),
    z.record(
      z.literal('a').overwrite(() => 'a'),
      z.string(),
    ),
    z.intersection(flat, flat),
    z.intersection(flat, z.object({}).catchall(z.string())),
  ])
    expect(factsOf(different).jsonOutputFingerprint).not.toBe(
      factsOf(flat).jsonOutputFingerprint,
    )

  const record = z.object({ x: choice })
  for (const changed of [
    z.object({ x: choice.overwrite((v) => v / 2) }),
    record.default({ x: 3 }),
  ]) {
    expect(factsOf(record).jsonOutputFingerprint).not.toBe(
      factsOf(changed).jsonOutputFingerprint,
    )
  }
})

it('should bound the cross-product of piped alternatives', () => {
  const options = z.union([z.int(), z.int()])
  let field: z.ZodType<number, number> = options
  for (let i = 0; i < 18; i++) field = field.pipe(options)
  expect(() => rows(field.pipe(z.number()))).toThrow(SchemaError)
})

it('should bound expansion of nested exhaustive record keys', () => {
  let field: z.ZodType = z.string()
  const keys = z.enum(['a', 'b'])
  for (let i = 0; i < 20; i++) field = z.record(keys, field)
  expect(factsOf(z.array(field)).jsonOutputCompatible).toBe(false)
})

it('should reject non-JSON values introduced by a default or overwrite before encoding', () => {
  const original = z.object({ x: z.string() })
  const extra = { x: 'ok', extra: new Date() }
  for (const field of [original.default(extra), original.overwrite(() => extra)]) {
    const Table = rows(field)
    const parsed = validateInsertRow(
      Table,
      field instanceof z.ZodDefault ? { id: 'x' } : { id: 'x', field: { x: 'ok' } },
    )

    for (const dialect of [postgresDialect, sqliteDialect]) {
      const mapper = createValueMapper(dialect, {}, [Table])
      expect(() => mapper.mapParam(Table, 'field', parsed.field)).toThrow(QueryError)
      const overridden = createValueMapper(dialect, { mapParamValue: () => 'custom' }, [
        Table,
      ])

      expect(overridden.mapParam(Table, 'field', parsed.field)).toBe('custom')
    }
  }
})
