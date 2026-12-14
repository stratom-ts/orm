import postgresql from 'db0/connectors/postgresql'
import { string } from 'valibot'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'

import type { ColumnNamingFunction } from '@/index'
import {
  createDatabase,
  createDb0PostgresOperationSessionProvider,
  defineTable,
} from '@/index'

import { useHistoryDatabase } from './postgresHistoryDatabase'

const fixture = useHistoryDatabase()
const Accounts = defineTable('accounts', { id: string() }, { primaryKey: 'id' })

afterEach(async () => {
  await fixture.first().query('drop table if exists accounts')
})

/** Commit external DDL between the history read and the report's catalog observation. */
function client() {
  const connector = postgresql({ url: fixture.url() })
  const provider = createDb0PostgresOperationSessionProvider(connector)
  const columns = vi.fn<ColumnNamingFunction>(({ column }) => column)
  let pending = true
  const open = vi.fn<typeof provider.open>(async () => {
    const session = await provider.open()
    return {
      ...session,
      async query(query: Parameters<typeof session.query>[0]) {
        const result = await session.query(query)

        if (pending && query.sql.includes('order by h.ordinal')) {
          pending = false
          await fixture.first().query('alter table accounts add column extra text')
        }

        return result
      },
    }
  })

  const db = createDatabase({
    schemas: [Accounts],
    connector,
    operationSessionProvider: { ...provider, open },
    naming: { columns },
    migrationHistory: true,
  })

  onTestFinished(() => db.close())
  return { db, open, columns }
}

it('should observe the baseline and catalog in one pinned read and refresh on the next report', async () => {
  const { db, open, columns } = client()
  await db.runMigrations()
  open.mockClear()
  columns.mockClear()
  const migration = db.migrate()
  const first = await migration.report()
  expect(first).toMatchObject({
    status: 'complete',
    baseline: { state: 'verified' },
    drift: { status: 'complete', differences: [] },
  })

  expect(open).toHaveBeenCalledTimes(1)
  const next = await migration.report()
  expect(next.baseline).toEqual(first.baseline)

  expect(next.drift?.differences).toMatchObject([
    { kind: 'extra', property: 'column', target: { column: { spelling: 'extra' } } },
  ])

  expect(columns).not.toHaveBeenCalled()
})

it('should withhold drift at read committed and preserve caller ownership at both isolation levels', async () => {
  const { db, open } = client()
  await db.runMigrations()
  open.mockClear()

  await db.transaction(async (tx) => {
    const report = await tx.migrate().report()
    expect(report).toMatchObject({
      status: 'incomplete',
      baseline: { state: 'verified' },
      declared: { status: 'complete', differences: [] },
      drift: { status: 'unavailable', issues: [{ code: 'transactionIsolation' }] },
    })

    await tx.insert(Accounts).values({ id: 'committed' }).execute()
  })

  await db.transaction(
    async (tx) => {
      const report = await tx.migrate().report()
      expect(report.status).toBe('complete')

      expect(report.drift?.differences).toMatchObject([
        { kind: 'extra', property: 'column', target: { column: { spelling: 'extra' } } },
      ])

      expect(await tx.from(Accounts).execute()).toEqual([{ id: 'committed' }])
    },
    { isolationLevel: 'serializable' },
  )

  expect(open).toHaveBeenCalledTimes(2)
})
