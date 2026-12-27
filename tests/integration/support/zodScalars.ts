import {
  bigint,
  boolean,
  date,
  ipv4,
  isoDate,
  isoTime,
  isoTimeSecond,
  mac48,
  maxValue,
  minValue,
  number,
  picklist,
  pipe,
  safeInteger,
  string,
  transform,
  uuid,
} from 'valibot'
import { expect } from 'vitest'
import { z } from 'zod'

import type { Db } from '@/index'
import { QueryError, ValidationError, column, defineTable } from '@/index'
import { column as zodColumn, defineTable as zodTable } from '@/zod'

import type { DialectIntegrationAdapter } from './dialectIntegrationContract'

const defaultState = { databaseDefault: { kind: 'literal', value: 'draft' } } as const
const decimal = { physicalType: { postgresql: 'numeric', sqlite: 'TEXT' } } as const
const mapped = {
  physicalType: { postgresql: 'text', sqlite: 'TEXT' },
  mapParam: (value: unknown) => 'n' + String(value),
  mapResult: (value: unknown) => Number(String(value).slice(1)),
} as const

const Scalars = zodTable(
  'zod_scalars',
  {
    id: z.uuid(),
    host: z.ipv4(),
    mac: z.mac(),
    safe: z.int(),
    counter: z.int64(),
    large: z.bigint(),
    amount: zodColumn(z.string(), decimal),
    state: zodColumn(z.enum(['draft', 'sent']), defaultState),
    status: z.literal([100, 200]),
    ratio: z.literal<readonly number[]>([1, 2]).overwrite((value) => value / 2),
    enabled: z.boolean(),
    day: z.iso.date(),
    minute: z.iso.time({ precision: -1 }),
    second: z.iso.time({ precision: 0 }),
    exact: z.iso.datetime({ offset: true }),
    date: z.date(),
    mapped: zodColumn(z.number(), mapped),
  },
  { primaryKey: 'id' },
)

const Equivalent = defineTable(
  'valibot_scalars',
  {
    id: pipe(string(), uuid()),
    host: pipe(string(), ipv4()),
    mac: pipe(string(), mac48()),
    safe: pipe(number(), safeInteger()),
    counter: pipe(bigint(), minValue(-(2n ** 63n)), maxValue(2n ** 63n - 1n)),
    large: bigint(),
    amount: pipe(string(), column(decimal)),
    state: pipe(picklist(['draft', 'sent']), column(defaultState)),
    status: picklist([100, 200]),
    ratio: pipe(
      picklist([1, 2]),
      transform((value) => value / 2),
      number(),
    ),
    enabled: boolean(),
    day: pipe(string(), isoDate()),
    minute: pipe(string(), isoTime()),
    second: pipe(string(), isoTimeSecond()),
    exact: string(),
    date: date(),
    mapped: pipe(number(), column(mapped)),
  },
  { primaryKey: 'id' },
)

const postgresTypes = {
  id: 'uuid',
  host: 'inet',
  mac: 'macaddr',
  safe: 'bigint',
  counter: 'bigint',
  large: 'numeric',
  amount: 'numeric',
  state: 'text',
  status: 'smallint',
  ratio: 'double precision',
  enabled: 'boolean',
  day: 'date',
  minute: 'time without time zone',
  second: 'time without time zone',
  exact: 'text',
  date: 'timestamp with time zone',
  mapped: 'text',
}

const sqliteTypes = {
  id: 'TEXT',
  host: 'TEXT',
  mac: 'TEXT',
  safe: 'INTEGER',
  counter: 'BIGINT',
  large: 'BIGINT',
  amount: 'TEXT',
  state: 'TEXT',
  status: 'INTEGER',
  ratio: 'REAL',
  enabled: 'BOOLEAN',
  day: 'TEXT',
  minute: 'TEXT',
  second: 'TEXT',
  exact: 'TEXT',
  date: 'DATETIME',
  mapped: 'TEXT',
}

function scalarRow(pg: boolean) {
  return {
    id: 'b88122e8-2483-44a6-9048-a584fc417cc0',
    host: '192.0.2.42',
    mac: 'ab:cd:ef:12:34:56',
    safe: Number.MAX_SAFE_INTEGER,
    counter: 2n ** 63n - 1n,
    large: pg ? 2n ** 80n : -(2n ** 63n),
    amount: '12345678901234567890.1200',
    status: 100,
    ratio: 1,
    enabled: true,
    day: '2026-01-02',
    minute: '03:04',
    second: '03:04:05',
    exact: '2026-01-02T03:04:05.123456789+05:30',
    date: new Date('2026-01-02T03:04:05.678Z'),
    mapped: 7,
  } as const
}

async function checkRows(
  db: Db<readonly [typeof Scalars, typeof Equivalent]>,
  readColumnTypes: (table: string) => Promise<Record<string, string>>,
  pg: boolean,
) {
  const row = scalarRow(pg)
  for (const Table of [Scalars, Equivalent]) {
    expect(await readColumnTypes(Table.getTableMetadata().name)).toEqual(
      pg ? postgresTypes : sqliteTypes,
    )

    const expected = { ...row, state: 'draft', ratio: 0.5 } as const
    await expect(db.insert(Table).values(row).returningAll().execute()).resolves.toEqual([
      expected,
    ])

    await expect(db.from(Table).where(expected).execute()).resolves.toEqual([expected])

    const patch = {
      state: 'sent',
      status: 200,
      mapped: 8,
      counter: -(2n ** 63n),
      safe: Number.MIN_SAFE_INTEGER,
    } as const

    await expect(
      db.update(Table).set(patch).where({ id: row.id }).returningAll().execute(),
    ).resolves.toEqual([{ ...expected, ...patch }])

    await expect(
      db.from(Table).where({ counter: patch.counter }).execute(),
    ).resolves.toEqual([{ ...expected, ...patch }])
  }
}

/** Check native storage and the public write/read contract against independent values. */
export async function assertZodScalarStorage(
  adapter: DialectIntegrationAdapter,
): Promise<void> {
  const pg = adapter.dialectId === 'postgresql'
  await adapter.withDatabase([Scalars, Equivalent], async ({ db, readColumnTypes }) => {
    await db.migrate().execute()
    await checkRows(db, readColumnTypes, pg)

    for (const Table of [Scalars, Equivalent]) {
      expect(() => db.update(Table).set({ safe: 2 ** 53 })).toThrow(ValidationError)

      if (!pg)
        expect(() =>
          db
            .update(Table)
            .set({ large: 2n ** 63n })
            .all()
            .compile(),
        ).toThrow(QueryError)
    }

    await expect(db.migrate().plan()).resolves.toEqual({ steps: [] })
  })
}
