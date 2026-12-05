import { date, number, pipe, string } from 'valibot'
import { expect, expectTypeOf, it } from 'vitest'

import { QueryError, alias, column, defineTable, eq } from '@/index'

import { withPostgresDatabase } from './postgresIntegration'

const Items = defineTable(
  'stream_items',
  {
    id: number(),
    label: pipe(string(), column({ name: 'physical_label' })),
    created: date(),
  },
  { primaryKey: 'id' },
)

const rows = [1, 2, 3, 4].map((id) => ({
  id,
  label: `item ${id}`,
  created: new Date('2026-01-01Z'),
}))

it('should stream mapped root rows through bounded cursor fetches on one read-only session', async () => {
  const events: { sql: string; physicalSession: string }[] = []
  await withPostgresDatabase(
    [Items],
    async ({ db }) => {
      await db.migrate().execute()
      await db.insert(Items).values(rows).execute()
      events.length = 0
      const received = []
      const iterator = db.from(Items).orderBy(Items.id).stream({ batchSize: 2 })
      expect(events).toEqual([])
      for await (const row of iterator) received.push(row)
      expect(received).toEqual(rows)
      expect(events[0]?.sql).toBe('begin read only')

      expect(
        events
          .filter(({ sql }) => sql.startsWith('FETCH'))
          .map(({ sql }) => sql.split(' ').slice(0, 3).join(' ')),
      ).toEqual(['FETCH FORWARD 2', 'FETCH FORWARD 2', 'FETCH FORWARD 2'])

      expect(new Set(events.map(({ physicalSession }) => physicalSession)).size).toBe(1)
      expect(events.at(-1)?.sql).toBe('commit')

      await db.transaction(async (tx) => {
        expect(
          await tx.sql`select name from pg_cursors where name like 'stratom_cursor_%'`,
        ).toEqual([])
      })
    },
    {
      hooks: {
        before(event) {
          events.push(event)
        },
      },
    },
  )
})

it('should close on early return, reject conflicting root work, and allow later writes', async () => {
  await withPostgresDatabase([Items], async ({ db }) => {
    await db.migrate().execute()
    await db.insert(Items).values(rows).execute()
    const iterator = db.from(Items).orderBy(Items.id).stream({ batchSize: 2 })
    expect((await iterator.next()).value).toEqual(rows[0])
    await expect(db.ping()).rejects.toBeInstanceOf(QueryError)
    await iterator.return?.()

    await db
      .insert(Items)
      .values({ ...rows[0], id: 5 })
      .execute()

    await db.transaction(async (tx) => {
      expect(
        await tx.sql`select name from pg_cursors where name like 'stratom_cursor_%'`,
      ).toEqual([])
    })

    expect(await db.from(Items).where({ id: 5 }).execute()).toHaveLength(1)
  })
})

it('should retain SELECT mapping and inference for projections, CTEs, compounds and joins', async () => {
  await withPostgresDatabase([Items], async ({ db }) => {
    await db.migrate().execute()
    await db.insert(Items).values(rows).execute()

    const selected = db
      .from(Items)
      .select((b) => [Items.id, b.as(Items.label, 'name'), Items.created])

    const cte = db.cte('chosen_stream', selected.where(eq(Items.id, 2)))
    const query = db.with(cte).from(cte)
    expectTypeOf(query.stream()).toEqualTypeOf<
      AsyncIterableIterator<{ id: number; name: string; created: Date }>
    >()

    const expected = await query.execute()
    const received = []
    for await (const row of query.stream()) received.push(row)
    expect(received).toEqual(expected)

    const compound = selected
      .where(eq(Items.id, 1))
      .unionAll(selected.where(eq(Items.id, 3)))
      .orderBy('id')

    const combined = []
    for await (const row of compound.stream({ batchSize: 1 })) combined.push(row)
    expect(combined).toEqual(await compound.execute())

    await db.transaction(async (tx) => {
      const Other = alias(Items, 'other_stream_items')

      const joined = tx
        .from(Items)
        .leftJoin(Other, (b) => b.eq(Items.id, Other.id))
        .select((b) => [Items.id, b.as(Other.label, 'name')])
        .orderBy(Items.id)

      const wanted = await joined.execute()
      const actual = []
      for await (const row of joined.stream({ batchSize: 2 })) {
        actual.push(row)
        await tx.ping()
      }

      expect(actual).toEqual(wanted)

      await tx
        .insert(Items)
        .values({ ...rows[0], id: 5 })
        .execute()
    })
  })
})

const Settings = defineTable(
  'stream_settings',
  { mode: string(), pid: number() },
  { primaryKey: 'pid' },
)

it('should enforce server read-only mode and release an abandoned stream during database close', async () => {
  await withPostgresDatabase([Items], async ({ db, admin, schema, createDatabase }) => {
    await db.migrate().execute()

    await admin.query(
      `create view "${schema}"."stream_settings" as select current_setting('transaction_read_only') as mode, pg_backend_pid() as pid`,
    )

    const settingsDb = createDatabase([Settings])
    const iterator = settingsDb.from(Settings).stream({ batchSize: 1 })
    const first = await iterator.next()

    if (first.done) throw new Error('Expected a server settings row')

    expect(first.value).toMatchObject({ mode: 'on' })
    const pid = first.value.pid
    await settingsDb.close()
    const activity = await admin.query(
      'select count(*)::integer as active from pg_stat_activity where pid = $1 and xact_start is not null',
      [pid],
    )

    expect(activity.rows).toEqual([{ active: 0 }])
    await expect(iterator.next()).rejects.toBeInstanceOf(QueryError)
  })
})
