import { getDotPath } from 'valibot'
import { expect, expectTypeOf, it, vi } from 'vitest'
import { z } from 'zod'

import { tableColumns } from '@/defineTable'
import type { InferInsert, InferSelect, InferUpdate } from '@/index'
import { SchemaError, ValidationError, alias, isTableHandle } from '@/index'
import { validateInsertRow, validateUpdatePatch } from '@/query/validate'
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

it('should reject unsupported fields and table options', () => {
  // @ts-expect-error primary key must be declared
  expect(() => defineTable('bad', shape, { primaryKey: 'missing' })).toThrow(SchemaError)

  // @ts-expect-error primary key must be a string field
  expect(() => defineTable('bad', shape, { primaryKey: 'enabled' })).toThrow(SchemaError)

  expect(() =>
    // @ts-expect-error indexes must reference declared columns
    defineTable('bad', shape, { primaryKey: 'id', indexes: [{ columns: ['missing'] }] }),
  ).toThrow(SchemaError)

  for (const field of [
    z.number(),
    z.string().nullable(),
    z.string().optional(),
    z.coerce.boolean(),
    z.coerce.string(),
    z.string().transform((s) => s.length),
  ]) {
    // @ts-expect-error unsupported field
    expect(() => defineTable('bad', { id: code, field }, { primaryKey: 'id' })).toThrow(
      /unsupported Zod column "field"/,
    )
  }

  const options = { name: 'x', readonly: true }
  expect(() => column(code, options)).toThrow(/unsupported Zod column option readonly/)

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
