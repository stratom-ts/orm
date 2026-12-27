import { getDotPath } from 'valibot'
import { expect, expectTypeOf, it, vi } from 'vitest'
import { z } from 'zod'

import { tableColumns } from '@/defineTable'
import { postgresDialect } from '@/dialects'
import type { InferInsert, InferSelect, InferUpdate } from '@/index'
import { SchemaError, ValidationError, alias, isTableHandle } from '@/index'
import {
  validateInsertRow,
  validateUpdatePatch,
  validateUpdatePatchWithStructuredValues,
} from '@/query/validate'
import { column, defineTable } from '@/zod'

const code = z.string().min(1).max(20)
const shape = {
  id: code,
  label: column(code, { name: 'display_name', unique: true }),
  enabled: z.boolean(),
}

const Rows = defineTable('rows', shape, {
  primaryKey: 'id',
  indexes: [{ columns: ['label'] }],
})

type Row = { id: string; label: string; enabled: boolean }

it('should preserve the native object, row types and independent column metadata', () => {
  const schema = z.object(shape)
  const Native = defineTable('native', schema, { primaryKey: 'id' })
  expect(Native.getSchema()).toBe(schema)
  expect(isTableHandle(Native)).toBe(true)
  expectTypeOf(Rows.getSchema()).toEqualTypeOf<typeof schema>()
  expectTypeOf(alias(Native, 'n').enabled.__type).toEqualTypeOf<boolean>()
  expectTypeOf<InferInsert<typeof Rows>>().toEqualTypeOf<Row>()
  expectTypeOf<InferSelect<typeof Rows>>().toEqualTypeOf<Row>()
  expectTypeOf<InferUpdate<typeof Rows>>().toEqualTypeOf<Partial<Row>>()
  expect(tableColumns(Rows).get('id')?.metadata).toBeUndefined()

  expect(tableColumns(Rows).get('label')).toMatchObject({
    metadata: { name: 'display_name', unique: true },
    facts: { stringConstraints: { minLength: 1, maxLength: 20 } },
  })
})

it('should replace column options without changing the original field or its methods', () => {
  const original = column(z.string().trim(), {
    databaseDefault: { kind: 'literal', value: 'old' },
    readonly: true,
  })

  const renamed = column(original, { name: 'new_name' })
  const Table = defineTable(
    'renamed',
    {
      id: code,
      original,
      renamed,
      extra: column(renamed, { readonly: true }).nullable(),
    },
    { primaryKey: 'id' },
  )

  expectTypeOf<InferInsert<typeof Table>>().toEqualTypeOf<{
    id: string
    original?: string
    renamed: string
    extra: string | null
  }>()

  expectTypeOf<InferUpdate<typeof Table>>().toEqualTypeOf<{
    id?: string
    renamed?: string
  }>()

  expect(renamed.min(3).safeParse(' a ').success).toBe(false)

  expect(tableColumns(Table).get('renamed')?.metadata).toEqual({
    kind: 'column',
    name: 'new_name',
  })

  expect(() => validateInsertRow(Table, { id: 'a', extra: null })).toThrow(/renamed/)

  expect(validateInsertRow(Table, { id: 'a', renamed: ' b ', extra: null })).toEqual({
    id: 'a',
    renamed: 'b',
    extra: null,
  })

  expect(validateUpdatePatch(Table, { renamed: ' c ' })).toEqual({ renamed: 'c' })
  expect(() => validateUpdatePatch(Table, { extra: null })).toThrow(/non-updatable/)
})

it('should allow a database-supplied optional primary key but reject nullable keys', () => {
  const original = column(z.string(), { readonly: true })
  const defaulted = column(original, {
    databaseDefault: { kind: 'literal', value: 'new' },
  })

  const Table = defineTable('keys', { id: defaulted.optional() }, { primaryKey: 'id' })

  expectTypeOf<InferInsert<typeof Table>>().toEqualTypeOf<{ id?: string }>()
  expectTypeOf<InferSelect<typeof Table>>().toEqualTypeOf<{ id: string }>()
  expectTypeOf<InferUpdate<typeof Table>>().toEqualTypeOf<{ id?: string }>()
  expect(validateInsertRow(Table, {})).toEqual({})
  expect(validateUpdatePatch(Table, { id: 'ok' })).toEqual({ id: 'ok' })

  expect(() =>
    // @ts-expect-error A nullable output cannot be a primary key.
    defineTable('bad', { id: defaulted.nullish() }, { primaryKey: 'id' }),
  ).toThrow(/cannot be nullable/)

  expect(() =>
    defineTable('bad', { id: z.string().optional() }, { primaryKey: 'id' }),
  ).toThrow(/requires a default/)
})

it('should reject unsupported fields and table options', () => {
  // @ts-expect-error primary key must be declared
  expect(() => defineTable('bad', shape, { primaryKey: 'missing' })).toThrow(SchemaError)

  // @ts-expect-error primary key must be a string or number field
  expect(() => defineTable('bad', shape, { primaryKey: 'enabled' })).toThrow(SchemaError)

  expect(() =>
    // @ts-expect-error indexes must reference declared columns
    defineTable('bad', shape, { primaryKey: 'id', indexes: [{ columns: ['missing'] }] }),
  ).toThrow(SchemaError)

  for (const field of [
    z.array(z.string()),
    z.coerce.boolean(),
    z.coerce.string(),
    z.string().transform((s) => s.length),
  ]) {
    // @ts-expect-error unsupported field
    expect(() => defineTable('bad', { id: code, field }, { primaryKey: 'id' })).toThrow(
      /unsupported Zod column "field"/,
    )
  }

  const options = { name: 'x', onUpdate: 'ignored' }
  expect(() => column(code, options)).toThrow(/unsupported Zod column option onUpdate/)

  expect(() =>
    defineTable('bad', { id: code, ['__proto__']: z.string() }, { primaryKey: 'id' }),
  ).toThrow(SchemaError)

  expect(() =>
    defineTable(
      'bad',
      z.object(shape).refine(() => false),
      { primaryKey: 'id' },
    ),
  ).toThrow(/object-level/)

  const pipe = z.object(shape).transform((row) => row)

  // @ts-expect-error a transformed object cannot be used as a table
  expect(() => defineTable('bad', pipe, { primaryKey: 'id' })).toThrow(SchemaError)
})

it('should reject lazy pipe inputs without evaluating them during inference', () => {
  const factory = vi.fn<() => z.ZodString>(() => z.string())

  const field = z
    .lazy(factory)
    .transform((value) => value)
    .pipe(z.string())

  expect(() => defineTable('bad', { id: code, field }, { primaryKey: 'id' })).toThrow(
    /unsupported lazy Zod input/,
  )

  expect(factory).not.toHaveBeenCalled()
})

it('should parse only supplied updates and reject invalid writes', () => {
  const check = vi.fn<() => boolean>(() => true)
  const Table = defineTable(
    'writes',
    { id: code.refine(check), name: z.string().trim() },
    { primaryKey: 'id' },
  )

  expect(validateInsertRow(Table, { id: 'id', name: ' name ' })).toEqual({
    id: 'id',
    name: 'name',
  })

  expect(validateUpdatePatch(Table, { name: ' new ' })).toEqual({ name: 'new' })
  expect(check).toHaveBeenCalledTimes(1)
  expect(() => validateInsertRow(Table, { id: 'id' })).toThrow(ValidationError)

  expect(() => validateInsertRow(Table, { id: 'id', name: 'ok', extra: true })).toThrow(
    /unknown/,
  )

  expect(() => validateUpdatePatch(Table, { extra: 1 })).toThrow(/unknown/)
  expect(() => validateUpdatePatch(Table, {})).toThrow(ValidationError)
})

function captureFailure(run: () => unknown): unknown {
  try {
    run()
  } catch (cause) {
    return cause
  }

  throw new Error('Expected failure')
}

it('should keep native details and nested issue locations on validation errors', () => {
  const Table = defineTable(
    'writes',
    { id: code.refine(() => false, { path: ['detail', 1], message: 'bad code' }) },
    { primaryKey: 'id' },
  )

  for (const [operation, validate] of [
    ['insert', validateInsertRow],
    ['update', validateUpdatePatch],
  ] as const) {
    const cause = captureFailure(() => validate(Table, { id: 'id' })) as ValidationError
    expect(cause).toBeInstanceOf(ValidationError)
    expect(cause).toMatchObject({ table: 'writes', operation })
    expect(cause.cause).toBeInstanceOf(z.ZodError)

    expect(cause.cause).toMatchObject({
      issues: [{ code: 'custom', path: ['id', 'detail', 1] }],
    })

    expect(getDotPath(cause.issues[0])).toBe('id.detail.1')
  }
})

it('should rethrow unexpected exceptions unchanged', () => {
  const defect = Object.freeze(new Error('defect'))
  const Table = defineTable(
    'writes',
    {
      id: code.refine(() => {
        throw defect
      }),
    },
    { primaryKey: 'id' },
  )

  expect(captureFailure(() => validateInsertRow(Table, { id: 'id' }))).toBe(defect)
})

it('should omit uncertain or unusable string bounds without executing callbacks', () => {
  const when = vi.fn<() => boolean>(() => false)
  const conditional = { when, abort: true }
  const upper = z.string().max(2).toUpperCase()
  const fields = {
    id: code,
    upper,
    conditional: z.string().max(2, conditional),
    empty: z.string().max(0),
  }

  const Table = defineTable('bounds', fields, { primaryKey: 'id' })
  expect(when).not.toHaveBeenCalled()
  expect(upper.parse('ßß')).toBe('SSSS')
  for (const key of ['upper', 'conditional', 'empty'])
    expect(tableColumns(Table).get(key)?.facts.stringConstraints).toEqual({})
})

function defaultsFixture() {
  const factory = vi.fn<() => string>(() => ' preset ')
  const format = vi.fn<(input: string) => string>((input) => input.trim() + '!')
  const text = z.string().transform(format).pipe(z.string())
  const Table = defineTable(
    'defaults',
    {
      id: z.string(),
      required: z.string().nullable(),
      note: z.string().nullish(),
      label: text.prefault(factory),
      short: z.string().max(2).default('long').optional(),
      enabled: column(z.boolean(), {
        databaseDefault: { kind: 'literal', value: true },
      }).optional(),
      stored: column(z.string().optional(), {
        databaseDefault: { kind: 'literal', value: 'stored' },
      }),
    },
    { primaryKey: 'id' },
  )

  return { Table, factory, format }
}

it('should separate optional input, nullable output, and native or database defaults', () => {
  const { Table } = defaultsFixture()
  expectTypeOf<InferInsert<typeof Table>>().toEqualTypeOf<{
    id: string
    required: string | null
    note?: string | null
    label?: string
    short?: string
    enabled?: boolean
    stored?: string
  }>()

  expectTypeOf<InferSelect<typeof Table>>().toEqualTypeOf<{
    id: string
    required: string | null
    note: string | null
    label: string
    short: string
    enabled: boolean
    stored: string
  }>()

  expect(tableColumns(Table).get('short')?.facts.stringConstraints).toEqual({})
})

it('should parse defaults once and omit absent database defaults', () => {
  const { Table, factory, format } = defaultsFixture()
  expect(factory).not.toHaveBeenCalled()
  expect(format).not.toHaveBeenCalled()

  expect(validateInsertRow(Table, { id: 'a', required: null })).toStrictEqual({
    id: 'a',
    required: null,
    label: 'preset!',
    short: 'long',
  })

  expect(
    validateInsertRow(Table, {
      id: 'b',
      required: 'ok',
      note: null,
      label: undefined,
      enabled: undefined,
    }),
  ).toStrictEqual({
    id: 'b',
    required: 'ok',
    note: null,
    label: 'preset!',
    short: 'long',
  })

  expect(
    validateInsertRow(Table, { id: 'c', required: null, label: ' c ', enabled: false }),
  ).toMatchObject({ label: 'c!', enabled: false })

  expect(factory).toHaveBeenCalledTimes(2)
  expect(format).toHaveBeenCalledTimes(3)
})

it('should require bare nullable fields and a value source for optional NOT NULL fields', () => {
  const { Table } = defaultsFixture()
  expect(() => validateInsertRow(Table, { id: 'a' })).toThrow(/required/)

  expect(() => validateInsertRow(Table, { id: 'a', required: undefined })).toThrow(
    /undefined/,
  )

  expect(() =>
    defineTable(
      'oops',
      { id: z.string(), missing: z.string().optional() },
      { primaryKey: 'id' },
    ),
  ).toThrow(/requires a default/)
})

it('should skip missing and structured patch columns and parse explicit defaults only once', () => {
  const factory = vi.fn<() => number>(() => 1)
  const transform = vi.fn<(value: number) => number>((value) => value + 1)
  const count = z.int().transform(transform).pipe(z.int()).prefault(factory)
  const Table = defineTable(
    'patches',
    { id: z.string(), count, other: count },
    { primaryKey: 'id' },
  )

  const token = {}
  expect(
    validateUpdatePatchWithStructuredValues(
      Table,
      { count: token, id: 'a' },
      (v) => v === token,
    ),
  ).toEqual({ count: token, id: 'a' })

  expect(validateUpdatePatch(Table, { id: 'b' })).toEqual({ id: 'b' })
  expect(() => validateUpdatePatch(Table, { id: undefined })).toThrow(/at least one/)
  expect(() => validateUpdatePatch(Table, { unknown: true })).toThrow(/unknown/)
  expect(factory).not.toHaveBeenCalled()
  expect(transform).not.toHaveBeenCalled()

  expect(validateUpdatePatch(Table, { count: undefined, id: undefined })).toEqual({
    count: 2,
  })

  expect(factory).toHaveBeenCalledTimes(1)
  expect(transform).toHaveBeenCalledTimes(1)
})

const Generated = defineTable(
  'generated',
  {
    id: column(z.int(), { generation: { kind: 'identity', mode: 'always' } }),
    sequence: column(z.int(), { generation: { kind: 'identity', mode: 'byDefault' } }),
    fixed: column(z.string(), { readonly: true }).nullable(),
    computed: column(z.string(), {
      generation: {
        kind: 'computed',
        storage: 'stored',
        expression: { kind: 'portableExpression', expression: 'currentTimestamp' },
      },
    }),
    length: z
      .string()
      .nullable()
      .transform((text) => (text ?? '').length + 1)
      .pipe(z.int()),
  },
  { primaryKey: 'id' },
)

it('should apply generation and readonly rules through wrappers to inserts and updates', () => {
  const Table = Generated
  expectTypeOf<InferInsert<typeof Table>>().toEqualTypeOf<{
    sequence?: number
    fixed: string | null
    length: string | null
  }>()

  expectTypeOf<InferUpdate<typeof Table>>().toEqualTypeOf<{
    sequence?: number
    length?: string | null
  }>()

  expectTypeOf<InferSelect<typeof Table>>().toEqualTypeOf<{
    id: number
    sequence: number
    fixed: string | null
    computed: string
    length: number
  }>()

  expect(tableColumns(Table).get('length')?.facts.nullable).toBe(false)

  expect(validateInsertRow(Table, { fixed: null, length: 'hi' })).toEqual({
    fixed: null,
    length: 3,
  })

  expect(validateUpdatePatch(Table, { sequence: 2, length: null })).toEqual({
    sequence: 2,
    length: 1,
  })

  for (const key of ['id', 'computed']) {
    expect(() => validateInsertRow(Table, { [key]: 1 })).toThrow(/non-insertable/)
    expect(() => validateUpdatePatch(Table, { [key]: 1 })).toThrow(/non-updatable/)
  }

  expect(() => validateUpdatePatch(Table, { fixed: 'new' })).toThrow(/non-updatable/)
})

it('should reject a missing parser output before a NOT NULL insert', () => {
  const Table = defineTable(
    'unavailable',
    {
      id: z.string(),
      missing: z
        .string()
        .optional()
        .prefault(() => undefined),
      transformed: z
        .string()
        .transform((value) => (value === 'none' ? undefined : value))
        .pipe(z.string().optional()),
    },
    { primaryKey: 'id' },
  )

  const issue = captureFailure(() =>
    validateInsertRow(Table, { id: 'a', transformed: 'none' }),
  ) as ValidationError

  expect(issue).toBeInstanceOf(ValidationError)

  expect(issue.issues.map((entry) => getDotPath(entry))).toEqual([
    'missing',
    'transformed',
  ])

  expect(issue.cause).toBeInstanceOf(z.ZodError)
})

it('should drop bypassed or overwritten integer checks from storage inference', () => {
  const Table = defineTable(
    'numbers',
    {
      id: z.int(),
      fractional: z.int().default(1.5),
      halved: z.int().overwrite((value) => value / 2),
    },
    { primaryKey: 'id' },
  )

  expect(tableColumns(Table).get('id')?.facts.numberConstraints.isInteger).toBe(true)
  expect(tableColumns(Table).get('fractional')?.facts.numberConstraints).toEqual({})
  expect(tableColumns(Table).get('halved')?.facts.numberConstraints).toEqual({})

  expect(validateInsertRow(Table, { id: 1, halved: 3 })).toEqual({
    id: 1,
    halved: 1.5,
    fractional: 1.5,
  })
})

it('should size PostgreSQL integer columns from unconditional format and range checks', () => {
  const when = vi.fn<() => boolean>(() => false)
  const condition = { when, abort: true }
  const Table = defineTable(
    'integer_bounds',
    {
      id: z.int(),
      signed: z.int32(),
      unsigned: z.uint32(),
      narrow: z.int().min(-100).max(100),
      conditional: z.int32(condition),
      conditionalRange: z.uint32().max(100, condition),
      overwritten: z.int32().overwrite((value) => value / 2),
      defaulted: z.uint32().default(1.5),
    },
    { primaryKey: 'id' },
  )

  const fields = tableColumns(Table)
  const typeOf = (name: string) =>
    postgresDialect.schema.inferColumnType(fields.get(name)!.facts)

  expect(when).not.toHaveBeenCalled()
  expect(typeOf('id')).toBe('bigint')
  expect(typeOf('signed')).toBe('integer')
  expect(typeOf('unsigned')).toBe('bigint')
  expect(typeOf('narrow')).toBe('smallint')
  for (const name of ['conditional', 'conditionalRange', 'overwritten', 'defaulted'])
    expect(typeOf(name)).toBe('double precision')

  expect(
    validateInsertRow(Table, {
      id: 1,
      signed: -1,
      unsigned: 2 ** 31,
      narrow: 5,
      conditional: 1.5,
      conditionalRange: 2 ** 31,
      overwritten: 3,
    }),
  ).toMatchObject({
    conditional: 1.5,
    conditionalRange: 2 ** 31,
    overwritten: 1.5,
    defaulted: 1.5,
  })
})
