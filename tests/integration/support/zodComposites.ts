import {
  array,
  boolean,
  date,
  intersect,
  literal,
  null as nullValue,
  nullable,
  number,
  object,
  parseJson,
  pipe,
  record,
  string,
  tuple,
  union,
  variant,
} from 'valibot'
import { expect } from 'vitest'
import { z } from 'zod'

import type { Db } from '@/index'
import { column, defineTable } from '@/index'
import { column as zodColumn, defineTable as zodTable } from '@/zod'

import type { DialectIntegrationAdapter } from './dialectIntegrationContract'

const seed = { databaseDefault: { kind: 'literal', value: '["seed"]' } } as const
const dateMapping = {
  physicalType: { postgresql: 'text', sqlite: 'TEXT' },
  mapParam: (value: unknown) => (value as { at: Date }).at.toISOString(),
  mapResult: (value: unknown) => ({ at: new Date(String(value)) }),
}

const Documents = zodTable(
  'zod_documents',
  {
    id: z.string(),
    pair: z.tuple([z.string(), z.number()]),
    labels: zodColumn(z.array(z.string()), seed),
    flags: z.record(z.string(), z.boolean()),
    info: z.union([z.object({ name: z.string().nullable() }), z.null()]),
    details: z.intersection(
      z.object({ owner: z.string() }),
      z.object({ priority: z.number() }),
    ),
    event: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('open'), user: z.string() }),
      z.object({ kind: z.literal('close'), reason: z.string() }),
    ]),
    parsed: z
      .string()
      .transform((text): unknown => JSON.parse(text))
      .pipe(z.object({ count: z.number() })),
    custom: zodColumn(z.object({ at: z.date() }), dateMapping),
  },
  { primaryKey: 'id' },
)

const Equivalent = defineTable(
  'valibot_documents',
  {
    id: string(),
    pair: tuple([string(), number()]),
    labels: pipe(array(string()), column(seed)),
    flags: record(string(), boolean()),
    info: union([object({ name: nullable(string()) }), nullValue()]),
    details: intersect([object({ owner: string() }), object({ priority: number() })]),
    event: variant('kind', [
      object({ kind: literal('open'), user: string() }),
      object({ kind: literal('close'), reason: string() }),
    ]),
    parsed: pipe(string(), parseJson(), object({ count: number() })),
    custom: pipe(object({ at: date() }), column(dateMapping)),
  },
  { primaryKey: 'id' },
)

type DocumentsDb = Db<readonly [typeof Documents, typeof Equivalent]>

const row = {
  id: 'doc',
  pair: ['v', 1] as [string, number],
  flags: { ready: true },
  info: { name: null },
  details: { owner: 'a', priority: 42 },
  event: { kind: 'open', user: 'alice' },
  parsed: '{"count":3}',
  custom: { at: new Date('2026-03-02T09:12:00Z') },
} as const

async function checkDocument(
  db: DocumentsDb,
  Table: typeof Documents | typeof Equivalent,
  nativeSql: (sql: string) => Promise<void>,
  pg: boolean,
) {
  const expected = { ...row, labels: ['seed'], parsed: { count: 3 } }
  await expect(db.insert(Table).values(row).returningAll().execute()).resolves.toEqual([
    expected,
  ])

  await expect(
    db.from(Table).where({ parsed: expected.parsed }).execute(),
  ).resolves.toEqual([expected])

  // Update only when the catalogued JSON really contains a nested null.
  const table = Table.getTableMetadata().name
  const check = pg ? "jsonb_typeof(info->'name')" : "json_type(info,'$.name')"
  await nativeSql(`update ${table} set id='checked' where ${check}='null'`)

  const event = { kind: 'close', reason: 'done' } as const
  await expect(
    db
      .update(Table)
      .set({ event, info: null, parsed: '{"count":4}' })
      .where({ id: 'checked' })
      .returning([Table.event, Table.info, Table.parsed])
      .execute(),
  ).resolves.toEqual([{ event, info: null, parsed: { count: 4 } }])

  await nativeSql(`update ${table} set id='sql-null' where info is null`)

  await expect(
    db
      .from(Table)
      .where({ id: 'sql-null' })
      .select([Table.pair, Table.details])
      .execute(),
  ).resolves.toEqual([{ pair: row.pair, details: row.details }])
}

/** Match catalog storage, values and projection contracts across providers. */
export async function assertZodCompositeStorage(
  adapter: DialectIntegrationAdapter,
): Promise<void> {
  const pg = adapter.dialectId === 'postgresql'
  const text = pg ? 'text' : 'TEXT'
  const json = pg ? 'jsonb' : 'JSON'
  await adapter.withDatabase(
    [Documents, Equivalent],
    async ({ db, nativeSql, readColumnTypes }) => {
      await db.migrate().execute()

      for (const Table of [Documents, Equivalent]) {
        expect(await readColumnTypes(Table.getTableMetadata().name)).toEqual({
          id: text,
          pair: json,
          labels: json,
          flags: json,
          info: json,
          details: json,
          event: json,
          parsed: json,
          custom: text,
        })

        await checkDocument(db, Table, nativeSql, pg)
      }

      const left = db.from(Documents).select([Documents.pair])
      const right = db.from(Equivalent).select([Equivalent.pair])
      await expect(left.union(right).execute()).resolves.toEqual([{ pair: row.pair }])
      await expect(db.migrate().plan()).resolves.toEqual({ steps: [] })
    },
  )
}
