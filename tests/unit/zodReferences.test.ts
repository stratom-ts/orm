import { expect, expectTypeOf, it, vi } from 'vitest'
import { z } from 'zod'

import { lowerDesiredSchema, registerDesiredSchema } from '@/ddl/desiredSchema'
import { tableColumns } from '@/defineTable'
import { postgresDialect, sqliteDialect } from '@/dialects'
import { POSTGRES_IDENTITY_POLICY } from '@/dialects/postgres/identity'
import type { InferInsert, InferSelect, InferUpdate } from '@/index'
import { MigrationError, SchemaError, ValidationError } from '@/index'
import { createCanonicalRelationIdentityModule } from '@/migrations/canonicalRelationIdentity'
import { createValueMapper } from '@/query'
import { validateInsertRow } from '@/query/validate'
import type { ReferenceTarget } from '@/zod'
import { column, defineTable, reference } from '@/zod'

const identities = () =>
  createCanonicalRelationIdentityModule({
    policy: POSTGRES_IDENTITY_POLICY,
    context: {
      writableDefault: [
        { role: 'database', spelling: 'test' },
        { role: 'schema', spelling: 'public' },
      ],
    },
  })

const id = { id: z.string() }
type IdTarget = ReferenceTarget<typeof id>
const Target = defineTable(
  'target',
  {
    id: column(z.string().min(3), {
      name: 'parent_key',
      unique: true,
      readonly: true,
      databaseDefault: { kind: 'literal', value: 'abc' },
      physicalType: { postgresql: 'varchar(20)', sqlite: 'VARCHAR(20)' },
    }),
    label: z.string(),
  },
  { primaryKey: 'id' },
)

function reusedReference() {
  const callback = vi.fn<() => typeof Target>(() => Target)
  const link = reference(z.string().min(2), callback, 'id', { onUpdate: 'cascade' })
  const Source = defineTable(
    'source',
    {
      ...id,
      eager: reference(Target, 'id'),
      first: link,
      second: column(link.nullable(), { name: 'second_id', readonly: true }),
      third: column(reference(Target, 'id'), {
        databaseDefault: { kind: 'literal', value: 'abc' },
      }),
    },
    { primaryKey: 'id' },
  )

  return { callback, link, Source }
}

it('should keep validation and source options local through clones and wrappers', () => {
  const { callback, link, Source } = reusedReference()
  expectTypeOf<InferInsert<typeof Source>>().toEqualTypeOf<{
    id: string
    eager: string
    first: string
    second: string | null
    third?: string
  }>()

  expectTypeOf<InferUpdate<typeof Source>>().toEqualTypeOf<{
    id?: string
    eager?: string
    first?: string
    third?: string
  }>()

  expectTypeOf<InferSelect<typeof Source>>().toEqualTypeOf<{
    id: string
    eager: string
    first: string
    second: string | null
    third: string
  }>()

  expect(Source.getSchema().shape.first).toBe(link)
  expect(Source.getSchema().shape.eager).toBeInstanceOf(z.ZodString)
  expect(tableColumns(Source).get('eager')?.metadata).toBeUndefined()
  expect(tableColumns(Target).get('id')?.metadata?.unique).toBe(true)
  const data = { id: 's', eager: 'abc', first: 'ab', second: null }
  expect(validateInsertRow(Source, data)).toEqual(data)

  expect(() => validateInsertRow(Source, { ...data, eager: 'ab' })).toThrow(
    ValidationError,
  )

  expect(() => validateInsertRow(Source, { ...data, first: 'a' })).toThrow(
    ValidationError,
  )

  expect(callback).not.toHaveBeenCalled()
})

it('should resolve a reused declaration once per graph and inherit physical storage', () => {
  const { callback, Source } = reusedReference()
  const graph = registerDesiredSchema([Target, Source], identities())
  expect(callback).toHaveBeenCalledTimes(1)

  expect(graph.tables[0].columns[3]).toMatchObject({
    metadata: { name: 'second_id' },
    facts: { nullable: true },
    reference: {
      metadata: { onUpdate: 'cascade' },
      targetColumn: { spelling: 'parent_key' },
    },
  })

  expect(
    Object.isFrozen(graph.tables[0].columns[3].reference?.metadata.target.relation),
  ).toBe(true)

  for (const dialect of [postgresDialect, sqliteDialect]) {
    const mapper = createValueMapper(dialect, {}, [Target, Source])
    const inherited = mapper.columnTypes(Target).id
    expect(mapper.columnTypes(Source)).toMatchObject({
      first: inherited,
      second: inherited,
      eager: inherited,
    })
  }

  expect(callback).toHaveBeenCalledTimes(3)
})

function mappedTarget() {
  const convert = vi.fn<(text: string) => number>(Number)
  const opaque = z.string().transform(convert)
  const mappings = { mapParam: String, mapResult: Number }
  const custom = {
    physicalType: { postgresql: 'varchar(20)', sqlite: 'VARCHAR(20)' },
    unique: true,
    ...mappings,
  }

  const Parent = defineTable(
    'parent',
    {
      ...id,
      code: column(opaque, custom),
      other: column(opaque.nullable(), custom),
    },
    { primaryKey: 'id' },
  )

  return { Parent, mappings, convert, opaque }
}

it('should inherit explicit storage through eager references while keeping mappings local', () => {
  const { Parent, mappings, convert } = mappedTarget()
  const Child = defineTable(
    'child',
    {
      ...id,
      code: column(reference(Parent, 'code'), { ...mappings, unique: true }),
      other: column(reference(Parent, 'other'), mappings),
    },
    { primaryKey: 'id' },
  )

  const Leaf = defineTable(
    'leaf',
    { ...id, key: column(reference(Child, 'code'), mappings) },
    { primaryKey: 'id' },
  )

  expectTypeOf<InferSelect<typeof Child>>().toEqualTypeOf<{
    id: string
    code: number
    other: number
  }>()

  expect(tableColumns(Child).get('code')?.metadata?.physicalType).toBeUndefined()

  for (const dialect of [postgresDialect, sqliteDialect]) {
    const mapper = createValueMapper(dialect, {}, [Leaf, Child, Parent])
    const inherited = mapper.columnTypes(Parent).code
    expect(mapper.columnTypes(Leaf).key).toBe(inherited)
    expect(mapper.columnTypes(Child)).toMatchObject({ code: inherited, other: inherited })
  }

  expect(convert).not.toHaveBeenCalled()

  expect(validateInsertRow(Child, { id: 'a', code: '1', other: '2' })).toEqual({
    id: 'a',
    code: 1,
    other: 2,
  })
})

it('should still require both mapping directions for an opaque eager reference', () => {
  const { Parent, opaque } = mappedTarget()
  const key = reference(Parent, 'code')
  for (const field of [
    key,
    column(key, { mapParam: String }),
    column(key, { mapResult: Number }),
  ]) {
    const Child = defineTable('child', { ...id, field }, { primaryKey: 'id' })
    for (const dialect of [postgresDialect, sqliteDialect])
      expect(() => createValueMapper(dialect, {}, [Parent, Child])).toThrow(SchemaError)
  }

  expect(() =>
    defineTable('bad', { ...id, field: opaque }, { primaryKey: 'id' }),
  ).toThrow(SchemaError)

  const Deferred = defineTable(
    'deferred',
    { ...id, field: reference(opaque, () => Parent, 'code') },
    { primaryKey: 'id' },
  )

  expect(() => createValueMapper(sqliteDialect, {}, [Deferred, Parent])).toThrow(
    SchemaError,
  )
})

it('should lower lazy references through an opaque application transform using the inherited codec', () => {
  const key = z.codec(z.string(), z.number(), { encode: String, decode: Number })
  const Parent = defineTable(
    'parent',
    { ...id, code: column(z.string().transform(Number), { storage: key, unique: true }) },
    { primaryKey: 'id' },
  )

  const Middle = defineTable(
    'middle',
    { ...id, code: column(reference(Parent, 'code'), { unique: true }) },
    { primaryKey: 'id' },
  )

  const Child = defineTable(
    'child',
    { ...id, code: reference(key, () => Middle, 'code') },
    { primaryKey: 'id' },
  )

  const tables = [Child, Middle, Parent]
  const desired = lowerDesiredSchema(tables, identities(), postgresDialect.schema)
  const mapper = createValueMapper(postgresDialect, {}, tables)

  for (const table of desired.tables) {
    const code = table.columns.find((c) => c.identifier.spelling === 'code')

    expect(code?.dataType).toBe('text')
    expect(mapper.mapParam(table.handle, 'code', 17)).toBe('17')
    expect(mapper.mapResultValue(table.handle, 'code', '17')).toBe(17)
  }
})

it('should keep generated, wrapped and transformed target settings off eager fields', () => {
  const number = column(z.string(), { readonly: true }).transform(Number).pipe(z.int())
  const Parent = defineTable(
    'parent',
    {
      id: column(z.int(), { generation: { kind: 'identity', mode: 'always' } }),
      code: column(z.string().nullable().default('fallback'), { unique: true }),
      parsed: number,
    },
    { primaryKey: 'id', indexes: [{ columns: ['parsed'], unique: true }] },
  )

  const Child = defineTable(
    'child',
    {
      id: reference(Parent, 'id'),
      code: reference(Parent, 'code'),
      parsed: reference(Parent, 'parsed'),
    },
    { primaryKey: 'id' },
  )

  expectTypeOf<InferInsert<typeof Child>>().toEqualTypeOf<{
    id: number
    code: string
    parsed: string
  }>()

  expectTypeOf<InferUpdate<typeof Child>>().toEqualTypeOf<{
    id?: number
    code?: string
    parsed?: string
  }>()

  expectTypeOf<InferSelect<typeof Child>>().toEqualTypeOf<{
    id: number
    code: string
    parsed: number
  }>()

  expect(validateInsertRow(Child, { id: 1, code: 'ok', parsed: '2' })).toEqual({
    id: 1,
    code: 'ok',
    parsed: 2,
  })

  for (const field of tableColumns(Child).values()) expect(field.metadata).toBeUndefined()

  // @ts-expect-error output matches, but input must be a string
  reference(z.int(), () => Parent, 'parsed')

  // @ts-expect-error input matches, but output must be a number
  reference(z.string(), () => Parent, 'parsed')

  // @ts-expect-error only declared application keys are accepted
  reference(z.int(), () => Parent, 'missing')

  // @ts-expect-error eager keys must be declared
  expect(() => reference(Parent, 'missing')).toThrow(SchemaError)
})

it('should require local validation when omission or nullability is embedded in the target', () => {
  const factory = vi.fn<() => string>(() => 'seed')
  for (const schema of [
    z.string().default(factory).pipe(z.string()),
    z.union([z.string(), z.null()]),
    z
      .string()
      .nullable()
      .refine(() => true),
  ]) {
    const Parent = defineTable(
      'parent',
      { ...id, code: column(schema, { unique: true }) },
      { primaryKey: 'id' },
    )

    expect(() => reference(Parent, 'code')).toThrow(/local schema/)
    const field = reference(z.string(), () => Parent, 'code')
    expect(field.safeParse(null).success).toBe(false)
    expect(field.safeParse(undefined).success).toBe(false)
  }

  expect(factory).not.toHaveBeenCalled()
})

it('should reject invalid referential actions without resolving the target', () => {
  const target = vi.fn<() => typeof Target>(() => Target)
  for (const onDelete of ['set null', 'set default'] as const) {
    expect(() =>
      defineTable(
        'source',
        { ...id, link: reference(z.string(), target, 'id', { onDelete }) },
        { primaryKey: 'id' },
      ),
    ).toThrow(SchemaError)
  }

  expect(target).not.toHaveBeenCalled()
})

function source(target: () => IdTarget) {
  return defineTable(
    'source',
    { ...id, link: reference(z.string(), target, 'id') },
    { primaryKey: 'id' },
  )
}

it('should reject missing targets, non-keys, duplicate names and same-name substitutions', () => {
  const Source = source(() => Target)
  const Other = defineTable('target', { id: z.string() }, { primaryKey: 'id' })
  expect(() => registerDesiredSchema([Source], identities())).toThrow(/unregistered/)

  expect(() => registerDesiredSchema([Other, Source, Target], identities())).toThrow(
    /ambiguous/,
  )

  expect(() => registerDesiredSchema([Other, Source], identities())).toThrow(
    /differs from the registered/,
  )

  expect(() => createValueMapper(postgresDialect, {}, [Other, Source])).toThrow(
    /differs from the registered/,
  )

  const Invalid = defineTable(
    'bad',
    { ...id, link: reference(Target, 'label') },
    { primaryKey: 'id' },
  )

  expect(() => registerDesiredSchema([Target, Invalid], identities())).toThrow(
    /candidate key/,
  )

  const absent = source(() => undefined as unknown as IdTarget)
  expect(() =>
    lowerDesiredSchema([absent], identities(), postgresDialect.schema),
  ).toThrow(MigrationError)

  const missing = defineTable(
    'bad',
    {
      ...id,
      // @ts-expect-error invalid runtime target key
      link: reference(z.string(), () => Target, 'missing'),
    },
    { primaryKey: 'id' },
  )

  expect(() => registerDesiredSchema([Target, missing], identities())).toThrow(
    /missing application column/,
  )
})

it('should preserve callback defects and reject a changed relation or declaration', () => {
  const defect = new Error('defect')
  const Bad = source(() => {
    throw defect
  })

  const lower = vi.fn<() => unknown>(() =>
    lowerDesiredSchema([Target, Bad], identities(), postgresDialect.schema),
  )

  expect(lower).toThrow(defect)
  expect(lower.mock.results[0].value).toBe(defect)

  let selected: IdTarget = Target
  const Source = source(() => selected)
  registerDesiredSchema([Target, Source], identities())
  selected = defineTable('target', id, {
    primaryKey: 'id',
    namespace: [{ role: 'schema', spelling: 'other' }],
  })

  expect(() => registerDesiredSchema([Target, Source], identities())).toThrow(
    /identity changed/,
  )

  selected = defineTable('target', id, { primaryKey: 'id' })

  expect(() => registerDesiredSchema([Target, Source], identities())).toThrow(
    /column changed/,
  )
})

it('should resolve chained references against the declared namespace and unique index', () => {
  const Other = defineTable(
    'target',
    {
      id: z.string(),
      label: column(z.string(), { physicalType: { postgresql: 'uuid' } }),
    },
    {
      primaryKey: 'id',
      indexes: [{ columns: ['label'], unique: true }],
      namespace: [{ role: 'schema', spelling: 'other' }],
    },
  )

  const Middle = defineTable(
    'middle',
    { id: reference(z.string(), () => Other, 'label') },
    { primaryKey: 'id' },
  )

  const Last = defineTable('last', { id: reference(Middle, 'id') }, { primaryKey: 'id' })
  const graph = lowerDesiredSchema(
    [Target, Middle, Other, Last],
    identities(),
    postgresDialect.schema,
  )

  const middle = graph.tables.find((t) => t.identity.relation.spelling === 'middle')!
  const last = graph.tables.find((t) => t.identity.relation.spelling === 'last')!

  expect(middle.columns[0].reference?.relation.namespace[1].identifier.spelling).toBe(
    'other',
  )

  expect(last.columns[0].reference?.relation.relation.spelling).toBe('middle')
  expect(last.columns[0].dataType).toBe('uuid')
})

it('should reject reference-only cycles, incompatible families and physical overrides', () => {
  const tables = {
    A: defineTable(
      'a',
      { id: reference(z.string(), (): IdTarget => tables.B, 'id') },
      { primaryKey: 'id' },
    ),
    B: defineTable(
      'b',
      { id: reference(z.string(), (): IdTarget => tables.A, 'id') },
      { primaryKey: 'id' },
    ),
  }

  const lower = () =>
    lowerDesiredSchema([tables.A, tables.B], identities(), postgresDialect.schema)

  expect(lower).toThrow(/reference-only/)

  expect(() => createValueMapper(sqliteDialect, {}, [tables.A, tables.B])).toThrow(
    /reference-only/,
  )

  const wrong = defineTable(
    'wrong',
    {
      ...id,
      // @ts-expect-error number is incompatible with string
      link: reference(z.number(), () => Target, 'id'),
    },
    { primaryKey: 'id' },
  )

  expect(() => registerDesiredSchema([Target, wrong], identities())).toThrow(
    /incompatible/,
  )

  const mismatch = defineTable(
    'mismatch',
    {
      ...id,
      link: column(reference(Target, 'id'), { physicalType: { postgresql: 'integer' } }),
    },
    { primaryKey: 'id' },
  )

  expect(() =>
    lowerDesiredSchema([Target, mismatch], identities(), postgresDialect.schema),
  ).toThrow(MigrationError)
})
