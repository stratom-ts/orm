import { expect, vi } from 'vitest'
import { z } from 'zod'

import type { Db } from '@/index'
import { SchemaError, alias } from '@/index'
import { column, defineTable, reference } from '@/zod'

import type { DialectIntegrationAdapter } from './dialectIntegrationContract'

class Decimal {
  constructor(readonly value: string) {}
}

function fixture() {
  const encode = vi.fn<(d: Decimal) => string>((d: Decimal) => d.value)
  const decode = vi.fn<(s: string) => Decimal>((s: string) => new Decimal(s))
  const decimal = z.codec(z.string(), z.instanceof(Decimal), { encode, decode })
  const iso = z.codec(z.iso.datetime(), z.date(), {
    encode: (d) => d.toISOString(),
    decode: (s) => new Date(s),
  })

  const app = vi.fn<(s: string) => Decimal>((value: string) => new Decimal(value))
  const fallback = vi.fn<() => Decimal>(() => new Decimal('1.30'))
  const Prices = defineTable(
    'codec_prices',
    {
      id: z.string(),
      price: column(z.string().transform(app), {
        name: 'unit_price',
        storage: decimal,
        unique: true,
        physicalType: { postgresql: 'numeric' },
      }),
      fee: decimal.default(fallback),
      booked: column(iso, {
        databaseDefault: { kind: 'literal', value: '2026-01-02T00:00:00.000Z' },
      }),
      schedule: z.object({ reminders: z.array(iso.readonly().nullable()) }),
    },
    { primaryKey: 'id' },
  )

  const Orders = defineTable(
    'codec_orders',
    {
      id: z.string(),
      price: reference(Prices, 'price').nullable(),
    },
    { primaryKey: 'id' },
  )

  return { Prices, Orders, app, encode, decode, fallback }
}

type Fixture = ReturnType<typeof fixture>
type Database = Db<readonly [Fixture['Prices'], Fixture['Orders']]>
const text = '12345678901234567890.1234500'

async function checkWrites(
  db: Database,
  { Prices, app, encode, decode, fallback }: Fixture,
) {
  const at = '2026-03-01T12:34:56.789Z'
  const [row] = await db
    .insert(Prices)
    .values({ id: 'a', price: text, schedule: { reminders: [at, null] } })
    .returningAll()
    .execute()

  expect(row).toEqual({
    id: 'a',
    price: new Decimal(text),
    fee: new Decimal('1.30'),
    booked: new Date('2026-01-02T00:00:00.000Z'),
    schedule: { reminders: [new Date(at), null] },
  })

  expect([app, encode, decode, fallback].map((fn) => fn.mock.calls.length)).toEqual([
    1, 2, 2, 1,
  ])

  const amount = new Decimal(text)
  expect(
    await db.from(Prices).where({ price: amount }).select([Prices.price]).execute(),
  ).toEqual([{ price: amount }])

  expect([app, encode, decode].map((fn) => fn.mock.calls.length)).toEqual([1, 3, 3])

  expect(
    await db
      .update(Prices)
      .set({ price: text })
      .where({ id: 'a' })
      .returningAll()
      .execute(),
  ).toEqual([row])

  expect([app, encode, decode].map((fn) => fn.mock.calls.length)).toEqual([2, 4, 5])
  const raw = await db.execute(db.from(Prices).select([Prices.price]).compile())
  expect(Object.values(raw[0] as object)).toEqual([text])

  expect(
    await db
      .from(Prices)
      .where(Prices.price, 'in', [amount, new Decimal('0')])
      .select([Prices.id])
      .execute(),
  ).toEqual([{ id: 'a' }])

  expect([app, encode, decode].map((fn) => fn.mock.calls.length)).toEqual([2, 6, 5])
}

async function checkJoin(db: Database, { Prices, Orders }: Fixture) {
  const amount = new Decimal(text)

  await db
    .insert(Orders)
    .values([
      { id: 'first', price: text },
      { id: 'second', price: null },
    ])
    .execute()

  const p = alias(Prices, 'p')
  expect(
    await db
      .from(Orders)
      .leftJoin(p)
      .select([Orders.id, p.price])
      .orderBy(Orders.id)
      .execute(),
  ).toEqual([
    { id: 'first', price: amount },
    { id: 'second', price: null },
  ])
}

export async function assertZodStorageCodecs(
  adapter: DialectIntegrationAdapter,
): Promise<void> {
  const tables = fixture()
  const { Prices, Orders, app, encode, decode, fallback } = tables
  await adapter.withDatabase([Prices, Orders], async ({ db, readColumnTypes }) => {
    await db.migrate().execute()

    expect(await readColumnTypes('codec_prices')).toMatchObject(
      adapter.dialectId === 'sqlite'
        ? { unit_price: 'TEXT', fee: 'TEXT', schedule: 'JSON' }
        : { unit_price: 'numeric', fee: 'text', schedule: 'jsonb' },
    )

    expect([app, encode, decode, fallback].map((fn) => fn.mock.calls.length)).toEqual([
      0, 0, 0, 0,
    ])

    await checkWrites(db, tables)
    await checkJoin(db, tables)
    expect(await db.migrate().plan()).toEqual({ steps: [] })
  })
}

export async function assertAsyncReturningDecoder(
  adapter: DialectIntegrationAdapter,
): Promise<void> {
  const decode = vi.fn<(value: string) => string | Promise<string>>((value) =>
    value === 'delayed' ? Promise.resolve(value) : value,
  )

  const storage = z.codec(z.string(), z.string(), { encode: (value) => value, decode })
  const Items = defineTable(
    'codec_items',
    { id: z.int(), label: column(z.string(), { storage }) },
    { primaryKey: 'id' },
  )

  await adapter.withDatabase([Items], async ({ db }) => {
    await db.migrate().execute()
    expect(decode).not.toHaveBeenCalled()

    await expect(
      db.insert(Items).values({ id: 1, label: 'delayed' }).returningAll().execute(),
    ).rejects.toThrow(SchemaError)

    expect(decode).toHaveBeenCalledTimes(1)
    expect(await db.from(Items).select([Items.id]).execute()).toEqual([{ id: 1 }])
  })
}
