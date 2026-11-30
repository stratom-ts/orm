import assert from 'node:assert/strict'
import type { ObjectEntries } from 'valibot'
import { nullable, string } from 'valibot'
import { bench, describe } from 'vitest'

import { defineTable } from '@/index'

import {
  drainCleanup,
  postgresFixture,
  queueCleanup,
  schemaGraph,
  sqliteFixture,
} from './migrationFixtures'

type Change =
  | 'create 10 tables'
  | 'add nullable column / 1000 rows'
  | 'rebuild nullable column / 1000 rows'

type Fixture = Awaited<ReturnType<typeof sqliteFixture>>

/** Restores populated physical storage with independently known values before each sample. */
async function prepareChange(open: typeof sqliteFixture, change: Change) {
  const entries: ObjectEntries = {
    id: string(),
    label: change.startsWith('rebuild') ? nullable(string()) : string(),
    ...(change.startsWith('add') ? { added: nullable(string()) } : {}),
  }

  const table = defineTable('bench_change', entries, {
    primaryKey: 'id',
    indexes: [{ name: 'bench_change_label', columns: ['label'] }],
  })

  const fixture = await open(change.startsWith('create') ? schemaGraph(10) : [table])
  queueCleanup(fixture.close)

  if (!change.startsWith('create')) {
    await fixture.executor.execute({
      sql: 'create table bench_change (id text not null primary key, label text not null)',
      params: [],
    })

    await fixture.executor.execute({
      sql: 'create index bench_change_label on bench_change(label)',
      params: [],
    })

    const values = Array.from(
      { length: 1000 },
      (_, i) => `('row_${i}', 'value_${i}')`,
    ).join(',')

    await fixture.executor.execute({
      sql: `insert into bench_change (id, label) values ${values}`,
      params: [],
    })
  }

  const plan = await fixture.db.migrate().plan()
  const expected = change.startsWith('create')
    ? 'create_table'
    : change.startsWith('add')
      ? 'add_column'
      : 'drop_not_null'

  assert.ok(
    plan.steps.some((step) => step.kind === expected),
    `Expected ${expected}, received ${JSON.stringify(plan)}`,
  )

  return fixture
}

/** Checks convergence and all retained values outside the timed operation. */
async function verifyChange(fixture: Fixture, change: Change) {
  assert.deepEqual((await fixture.db.migrate().plan()).steps, [])

  if (change.startsWith('create')) return

  const rows = await fixture.executor.execute({
    sql: 'select id, label from bench_change order by id',
    params: [],
  })

  const expected = Array.from({ length: 1000 }, (_, i) => ({
    id: `row_${i}`,
    label: `value_${i}`,
  })).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  assert.deepEqual(
    rows.map((row) => ({ ...(row as Record<string, unknown>) })),
    expected,
  )

  if (change.startsWith('add')) {
    const nulls = await fixture.executor.execute({
      sql: 'select id from bench_change where added is not null',
      params: [],
    })

    assert.deepEqual(nulls, [])
  }
}

/** Tinybench task hooks restore storage before every timed iteration, including warmup. */
function changingBenchmark(open: typeof sqliteFixture, change: Change) {
  let fixture: Fixture
  bench(
    change,
    async () => {
      await fixture.db.migrate().execute()
    },
    {
      time: 1000,
      warmupTime: 300,
      iterations: 20,
      throws: true,
      setup(task) {
        task.opts.beforeEach = async () => {
          await drainCleanup()
          fixture = await prepareChange(open, change)
        }

        task.opts.afterEach = async () => {
          try {
            await verifyChange(fixture, change)
          } finally {
            await drainCleanup()
          }
        }
      },
    },
  )
}

describe('SQLite changing schema', () => {
  changingBenchmark(sqliteFixture, 'create 10 tables')
  changingBenchmark(sqliteFixture, 'add nullable column / 1000 rows')
  changingBenchmark(sqliteFixture, 'rebuild nullable column / 1000 rows')
})

describe.skipIf(!process.env.POSTGRESQL_URL)('PostgreSQL changing schema', () => {
  changingBenchmark(postgresFixture, 'create 10 tables')
  changingBenchmark(postgresFixture, 'add nullable column / 1000 rows')
})
