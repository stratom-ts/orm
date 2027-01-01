import {
  bigint,
  getDotPath,
  intersect,
  maxLength,
  maxValue,
  minLength,
  minValue,
  nullable,
  number,
  object,
  picklist,
  pipe,
  safeInteger,
  string,
  union,
  uuid,
} from 'valibot'
import { expect, expectTypeOf, it } from 'vitest'
import { z } from 'zod'

import { tableColumns } from '@/defineTable'
import { postgresDialect, sqliteDialect } from '@/dialects'
import type { InferInsert, InferSelect, InferUpdate } from '@/index'
import { SchemaError, ValidationError, column, defineTable, reference } from '@/index'
import { createValueMapper } from '@/query/mapping'
import { validateInsertRow, validateUpdatePatch } from '@/query/validate'
import {
  column as zodColumn,
  reference as zodReference,
  defineTable as zodTable,
} from '@/zod'

import { note, parsedNote, valibotTables, zodTables } from '../helpers/providerParity'

const [People, Notes] = valibotTables
const [ZodPeople, ZodNotes] = zodTables
const primary = { primaryKey: 'id' } as const

it('should infer matching reference, transformed, defaulted and readonly columns', () => {
  type Insert = InferInsert<typeof Notes>
  type Select = InferSelect<typeof Notes>
  type Update = InferUpdate<typeof Notes>
  expectTypeOf<InferInsert<typeof ZodNotes>>().toEqualTypeOf<Insert>()
  expectTypeOf<InferSelect<typeof ZodNotes>>().toEqualTypeOf<Select>()
  expectTypeOf<InferUpdate<typeof ZodNotes>>().toEqualTypeOf<Update>()
  expectTypeOf<Insert['score']>().toEqualTypeOf<string>()
  expectTypeOf<Select['score']>().toEqualTypeOf<number>()
  expectTypeOf<Select['author']>().toEqualTypeOf<string | null>()
  expectTypeOf<Select['state']>().toEqualTypeOf<'open' | 'closed'>()
  expectTypeOf<typeof note>().toExtend<Insert>()
  expectTypeOf<Update>().not.toHaveProperty('ticket')

  expect(() => {
    // @ts-expect-error References use application keys.
    reference(People, 'person_key')
  }).toThrow(SchemaError)

  expect(() => {
    // @ts-expect-error References use application keys.
    zodReference(ZodPeople, 'person_key')
  }).toThrow(SchemaError)
})

it('should share composite key order and reject invalid members', () => {
  const fields = { id: string(), scope: string() }
  const zodFields = { id: z.string(), scope: z.string() }
  const options = { primaryKey: ['scope', 'id'] } as const
  const one = defineTable('records', fields, options)
  const two = zodTable('records', zodFields, options)
  expect(two.getTableMetadata()).toEqual(one.getTableMetadata())

  for (const primaryKey of [[], ['id', 'id']] as const) {
    expect(() => defineTable('bad', fields, { primaryKey })).toThrow(SchemaError)
    expect(() => zodTable('bad', zodFields, { primaryKey })).toThrow(SchemaError)
  }

  // @ts-expect-error A primary key must name existing application columns.
  expect(() => defineTable('bad', fields, { primaryKey: ['id', 'missing'] })).toThrow(
    SchemaError,
  )

  // @ts-expect-error A primary key must name existing application columns.
  expect(() => zodTable('bad', zodFields, { primaryKey: ['id', 'missing'] })).toThrow(
    SchemaError,
  )

  // @ts-expect-error Each Zod key member must have an eligible scalar output.
  expect(() => zodTable('bad', { ...zodFields, scope: z.boolean() }, options)).toThrow(
    SchemaError,
  )
})

it('should keep local column options through wrappers, later checks and deferred references', () => {
  const options = {
    readonly: true,
    databaseDefault: { kind: 'literal', value: 'a' },
  } as const

  const first = defineTable(
    'links',
    {
      id: string(),
      after: pipe(nullable(string()), column(options)),
      before: nullable(pipe(string(), column(options))),
      checked: pipe(string(), column(options), minLength(1)),
      person: reference(pipe(string(), column(options)), () => People, 'id', {
        onUpdate: 'cascade',
      }),
    },
    primary,
  )

  const second = zodTable(
    'links',
    {
      id: z.string(),
      after: zodColumn(z.string().nullable(), options),
      before: zodColumn(z.string(), options).nullable(),
      checked: zodColumn(z.string(), options).min(1),
      person: zodReference(zodColumn(z.string(), options), () => ZodPeople, 'id', {
        onUpdate: 'cascade',
      }),
    },
    primary,
  )

  type Update = { id?: string }
  expectTypeOf<InferUpdate<typeof first>>().toEqualTypeOf<Update>()
  expectTypeOf<InferUpdate<typeof second>>().toEqualTypeOf<Update>()
  expectTypeOf<InferInsert<typeof first>>().toEqualTypeOf<InferInsert<typeof second>>()

  for (const table of [first, second]) {
    expect(validateInsertRow(table, { id: 'k' })).toEqual({ id: 'k' })
    for (const name of ['after', 'before', 'checked', 'person'])
      expect(tableColumns(table).get(name)?.metadata).toEqual({
        ...options,
        kind: 'column',
      })

    expect(tableColumns(table).get('person')?.reference).toMatchObject({
      kind: 'lazy-reference',
      onUpdate: 'cascade',
    })
  }
})

function validationFailure(run: () => void) {
  try {
    run()
  } catch (error) {
    if (error instanceof ValidationError) return error

    throw error
  }

  throw new Error('expected nested validation error')
}

for (const [provider, tables] of [
  ['Valibot', valibotTables],
  ['Zod', zodTables],
] as const) {
  const [, Table] = tables
  it(
    'should validate ' +
      provider +
      ' writes with application paths and operation-specific fields',
    () => {
      expect(validateInsertRow(Table, note)).toEqual(parsedNote)
      expect(validateUpdatePatch(Table, { score: '0' })).toEqual({ score: 0 })

      expect(() => validateUpdatePatch(Table, { ticket: 'immutable' })).toThrow(
        ValidationError,
      )

      expect(() => validateInsertRow(Table, { ...note, author_key: 'ada' })).toThrow(
        ValidationError,
      )

      for (const [operation, validate] of [
        ['insert', validateInsertRow],
        ['update', validateUpdatePatch],
      ] as const) {
        const error = validationFailure(() =>
          validate(Table, {
            ...(operation === 'insert' ? note : {}),
            data: { flags: [true, 42] },
          }),
        )

        expect(error).toMatchObject({ operation, table: 'notes' })
        expect(getDotPath(error.issues[0])).toBe('data.flags.1')
      }
    },
  )

  it(
    'should resolve ' +
      provider +
      ' column hooks before client hooks and native defaults',
    () => {
      for (const dialect of [postgresDialect, sqliteDialect]) {
        const mapper = createValueMapper(
          dialect,
          { mapParamValue: () => 'client write', mapResultValue: () => 'client read' },
          tables,
        )

        expect(mapper.mapParam(Table, 'code', 'x')).toBe('db-x')
        expect(mapper.mapResultValue(Table, 'code', 'db-x')).toBe('x')
        expect(mapper.mapParam(Table, 'score', 42)).toBe('client write')
        expect(mapper.mapResultValue(Table, 'score', 42)).toBe('client read')
      }
    },
  )
}

const short = pipe(string(), maxLength(8))
const zShort = z.string().max(8)
const text = pipe(string(), uuid())
const bounded = pipe(number(), minValue(1), maxValue(5))
const zBounded = z.number().min(1).max(5)
const integer = pipe(number(), safeInteger())
const storage = [
  [
    'integer range',
    intersect([integer, bounded]),
    z.intersection(z.int(), zBounded),
    'smallint',
    'INTEGER',
  ],
  [
    'length',
    intersect([short, string()]),
    z.intersection(zShort, z.string()),
    'varchar(8)',
    'TEXT',
  ],
  [
    'bigint range',
    intersect([pipe(bigint(), minValue(1n)), pipe(bigint(), maxValue(5n))]),
    z.intersection(z.bigint().min(1n), z.bigint().max(5n)),
    'bigint',
    'BIGINT',
  ],
  [
    'format before validation',
    pipe(intersect([string(), text]), string()),
    z.intersection(z.string(), z.uuid()).pipe(z.string()),
    'uuid',
    'TEXT',
  ],
  [
    'bounded alternatives',
    pipe(string(), maxLength(80), union([short, short])),
    z
      .string()
      .max(80)
      .pipe(z.union([zShort, zShort])),
    'varchar(8)',
    'TEXT',
  ],
  [
    'integer before union',
    pipe(integer, union([bounded, bounded])),
    z.int().pipe(z.union([zBounded, zBounded])),
    'smallint',
    'INTEGER',
  ],
  [
    'finite before bounds',
    pipe(picklist([1, 2, 100000] as number[]), bounded),
    z.literal([1, 2, 100000] as number[]).pipe(zBounded),
    'smallint',
    'INTEGER',
  ],
] as const

it.each(storage)(
  'should combine storage evidence for %s',
  (_, field, zod, pg, sqlite) => {
    const one = defineTable('proofs', { id: string(), field }, primary)
    const two = zodTable('proofs', { id: z.string(), field: zod }, primary)
    for (const table of [one, two]) {
      const facts = tableColumns(table).get('field')!.facts
      expect(postgresDialect.schema.inferColumnType(facts)).toBe(pg)
      expect(sqliteDialect.schema.inferColumnType(facts)).toBe(sqlite)
    }
  },
)

it('should prove equivalent closed JSON outputs across intersections and validation pipes', () => {
  const first = object({ a: string() })
  const second = object({ b: number() })
  const both = object({ a: string(), b: number() })
  const zBoth = z.object({ a: z.string(), b: z.number() })
  const one = defineTable(
    'jsons',
    { id: string(), both, merged: intersect([first, second]), checked: pipe(both, both) },
    primary,
  )

  const two = zodTable(
    'jsons',
    {
      id: z.string(),
      both: zBoth,
      merged: z.intersection(z.object({ b: z.number() }), z.object({ a: z.string() })),
      checked: zBoth.pipe(zBoth),
    },
    primary,
  )

  const expected = tableColumns(one).get('both')!.facts.jsonOutputFingerprint
  expect(expected).toBeDefined()
  for (const table of [one, two])
    for (const property of ['both', 'merged', 'checked'])
      expect(tableColumns(table).get(property)?.facts.jsonOutputFingerprint).toEqual(
        expected,
      )
})

it('should bound products of repeated composite pipeline stages', () => {
  const stage = union([number(), pipe(number(), minValue(2))])
  const stages = pipe(stage, stage, stage, stage)
  const field = pipe(stages, stages, stages, stages)
  expect(() => {
    const table = defineTable('wide', { id: string(), field }, primary)
    return tableColumns(table).get('field')!.facts
  }).toThrow(/schema analysis limit/)
})
