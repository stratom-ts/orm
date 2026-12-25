import { number, optional, pipe, string } from 'valibot'
import { expectTypeOf, it } from 'vitest'

import type {
  CreateDatabaseConfig,
  InferInsert,
  InferSelect,
  InferUpdate,
  TableIdentityOf,
} from '@/index'
import { alias, column, createDatabase, defineTable, eq } from '@/index'
import type { TypedTable } from '@/types/tableHandle'

type Field<Input, Output = Input, Metadata = undefined> = {
  input: Input
  output: Output
  metadata: Metadata
  nullable: false
  optional: false
}

type EventSchema = { shape: 'events' }

type Events = TypedTable<
  EventSchema,
  'events',
  {
    id: Field<
      number,
      number,
      { kind: 'column'; generation: { kind: 'identity'; mode: 'always' } }
    >
    amount: Field<string, number>
    code: Field<string, string, { kind: 'column'; readonly: true }>
    date: {
      input: string
      output: Date
      metadata: undefined
      nullable: true
      optional: true
    }
  },
  { relation: 'events' }
>

it('should infer column references and read and write views without native entries', () => {
  expectTypeOf<ReturnType<Events['getSchema']>>().toEqualTypeOf<EventSchema>()
  expectTypeOf<Events['amount']['__type']>().toEqualTypeOf<number>()

  expectTypeOf<InferSelect<Events>>().toEqualTypeOf<{
    id: number
    amount: number
    code: string
    date: Date | null
  }>()

  expectTypeOf<InferInsert<Events>>().toEqualTypeOf<{
    amount: string
    code: string
    date?: string
  }>()

  expectTypeOf<InferUpdate<Events>>().toEqualTypeOf<{ amount?: string; date?: string }>()
})

// Compile only. No provider or native table is registered at runtime.
function queries(connector: CreateDatabaseConfig['connector'], events: Events) {
  const users = defineTable('users', { id: number() }, { primaryKey: 'id' })
  const db = createDatabase({ connector, schemas: [users, events] })
  const e = alias(events, 'e')
  expectTypeOf(e.getSchema()).toEqualTypeOf<EventSchema>()
  expectTypeOf<TableIdentityOf<typeof e>['alias']>().toEqualTypeOf<'e'>()
  const joined = db.from(users).leftJoin(e, eq(e.id, users.id)).select([e.amount])
  expectTypeOf(joined.execute()).toEqualTypeOf<Promise<{ amount: number | null }[]>>()

  const selected = db.from(events).where(events.amount, 'eq', 1).select([events.date])
  const dates = db.cte('dates', selected)
  expectTypeOf(db.with(dates).from(dates).execute()).toEqualTypeOf<
    Promise<{ date: Date | null }[]>
  >()

  const inserted = db.insert(events).values({ amount: '1', code: 'a' })
  const result = inserted.returning([events.amount])

  // @ts-expect-error The predicate consumes the number read from the database.
  db.from(events).where(events.amount, 'eq', '1')

  // @ts-expect-error The insert consumes the string before transformation.
  db.insert(events).values({ amount: 1, code: 'a' })

  // @ts-expect-error A readonly field cannot be patched.
  db.update(events).set({ code: 'b' })

  // @ts-expect-error Conflict targets must name columns on the table.
  inserted.onConflict(['unknown'])

  return result.execute()
}

it('should use the output type of the returning projection', () => {
  expectTypeOf(queries).returns.toEqualTypeOf<Promise<{ amount: number }[]>>()
})

it('should require a field that is only sometimes optional', () => {
  const field = (omit: boolean) => (omit ? optional(string(), 'a') : string())
  const sometimes = field(true)
  const rows = defineTable('rows', { id: string(), sometimes }, { primaryKey: 'id' })
  expectTypeOf<InferInsert<typeof rows>>().toEqualTypeOf<{
    id: string
    sometimes: string
  }>()
})

it('should apply omission rules to the common columns of union write targets', () => {
  const a = defineTable(
    'a',
    { id: string(), left: number(), tag: optional(string(), 'a') },
    { primaryKey: 'id' },
  )

  const b = defineTable(
    'b',
    {
      id: number(),
      right: string(),
      tag: pipe(string(), column({ generation: { kind: 'identity', mode: 'always' } })),
    },
    { primaryKey: 'id' },
  )

  type Target = typeof a | typeof b

  expectTypeOf<InferInsert<Target>>().toEqualTypeOf<{
    id: string | number
    tag: string
  }>()

  expectTypeOf<InferUpdate<Target>>().toEqualTypeOf<{
    id?: string | number
    tag?: string
  }>()
})
