import {
  array,
  bigint,
  boolean,
  date,
  minLength,
  nullable,
  object,
  optional,
  picklist,
  pipe,
  safeInteger,
  string,
  toNumber,
} from 'valibot'
import { z } from 'zod'

import { column, defineTable, reference } from '@/schema'
import {
  column as zodColumn,
  reference as zodReference,
  defineTable as zodTable,
} from '@/zod'

const primary = { primaryKey: 'id' } as const
const key = {
  name: 'person_key',
  physicalType: { postgresql: 'varchar(30)', sqlite: 'VARCHAR(30)' },
}

const author = { name: 'author_key' }
const actions = { onDelete: 'set null', onUpdate: 'cascade' } as const
const enabled = { databaseDefault: { kind: 'literal', value: true } } as const
const ticket = { readonly: true, name: 'ticket_number', unique: true } as const
const encoded = {
  mapParam: (value: unknown) => 'db-' + String(value),
  mapResult: (value: unknown) => String(value).slice(3),
}

const People = defineTable(
  'people',
  {
    id: pipe(string(), column(key)),
    label: string(),
  },
  primary,
)

const Notes = defineTable(
  'notes',
  {
    id: string(),
    author: pipe(nullable(reference(People, 'id', actions)), column(author)),
    ticket: pipe(string(), column(ticket), minLength(1)),
    score: pipe(string(), toNumber(), safeInteger()),
    enabled: pipe(boolean(), column(enabled)),
    state: optional(picklist(['open', 'closed']), 'open'),
    data: object({ flags: array(boolean()) }),
    at: date(),
    count: bigint(),
    code: pipe(string(), column(encoded)),
  },
  primary,
)

const ZodPeople = zodTable(
  'people',
  {
    id: zodColumn(z.string(), key),
    label: z.string(),
  },
  primary,
)

const ZodNotes = zodTable(
  'notes',
  {
    id: z.string(),
    author: zodColumn(zodReference(ZodPeople, 'id', actions).nullable(), author),
    ticket: zodColumn(z.string(), ticket).min(1),
    score: z.string().transform(Number).pipe(z.int()),
    enabled: zodColumn(z.boolean(), enabled),
    state: z.enum(['open', 'closed']).prefault('open'),
    data: z.object({ flags: z.array(z.boolean()) }),
    at: z.date(),
    count: z.bigint(),
    code: zodColumn(z.string(), encoded),
  },
  primary,
)

const valibotTables = [People, Notes] as const
const zodTables = [ZodPeople, ZodNotes] as const
const note = {
  id: 'a',
  author: 'ada',
  ticket: 'T1',
  score: '42',
  data: { flags: [true, false] },
  at: new Date('2026-03-02T09:12:00Z'),
  count: 42n,
  code: 'secret',
}

const parsedNote = { ...note, score: 42, state: 'open' as const }

export { valibotTables, zodTables, note, parsedNote }
