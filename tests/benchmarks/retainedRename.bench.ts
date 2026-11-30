import assert from 'node:assert/strict'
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

const Renamed = defineTable(
  'bench_rename',
  { id: string(), label: nullable(string()) },
  {
    primaryKey: 'id',
    indexes: [{ name: 'bench_rename_label', columns: ['label'] }],
  },
)

const expected = Array.from({ length: 1000 }, (_, i) => ({
  id: `row_${i}`,
  label: i % 3 === 0 ? null : `value_${i}`,
})).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

type State = Awaited<ReturnType<typeof prepareRetainedRename>>

/** Verifies convergence, empty retained previews, and every previously renamed value. */
async function verifyRetainedRename({ fixture, retained }: State) {
  assert.deepEqual((await fixture.db.migrate().plan()).steps, [])
  assert.deepEqual((await retained.plan()).steps, [])
  assert.deepEqual((await retained.dryRun()).actions, [])
  const rows = await fixture.executor.execute({
    sql: 'select id, label from bench_rename order by id',
    params: [],
  })

  assert.deepEqual(
    rows.map((row) => ({ ...(row as Record<string, unknown>) })),
    expected,
  )
}

/** Performs one real rename before sampling, including an index and populated storage. */
async function prepareRetainedRename(open: typeof sqliteFixture) {
  const fixture = await open([Renamed, ...schemaGraph(9)])

  const retained = fixture.db
    .migrate()
    .renameColumn({ table: Renamed, from: 'old_label', to: 'label' })

  try {
    await fixture.executor.execute({
      sql: 'create table bench_rename (id text not null primary key, old_label text)',
      params: [],
    })

    await fixture.executor.execute({
      sql: 'create index bench_rename_label on bench_rename (old_label)',
      params: [],
    })

    const values = expected
      .map((row) => `('${row.id}', ${row.label === null ? 'null' : `'${row.label}'`})`)
      .join(',')

    await fixture.executor.execute({
      sql: `insert into bench_rename (id, old_label) values ${values}`,
      params: [],
    })

    assert.ok((await retained.plan()).steps.some((step) => step.kind === 'rename_column'))
    await retained.execute()
    const state = { fixture, retained }
    await verifyRetainedRename(state)
    return state
  } catch (cause) {
    await fixture.close()
    throw cause
  }
}

/** Compares repeated startup runs with and without already-satisfied rename intent. */
function retainedRenameBenchmarks(open: typeof sqliteFixture) {
  for (const mode of ['plain', 'retained intent'] as const) {
    let state: State
    bench(
      `${mode} execute / 10 tables / 1000 renamed rows`,
      async () => {
        await (mode === 'plain' ? state.fixture.db.migrate() : state.retained).execute()
      },
      {
        time: 1000,
        warmupTime: 300,
        iterations: 20,
        throws: true,
        setup: async () => {
          await drainCleanup()
          state = await prepareRetainedRename(open)
        },
        teardown: () =>
          queueCleanup(async () => {
            try {
              await verifyRetainedRename(state)
            } finally {
              await state.fixture.close()
            }
          }),
      },
    )
  }
}

/** Restores a real pending rename before each sample and checks all values afterwards. */
function pendingRenameBenchmark(open: typeof sqliteFixture) {
  let state: State
  bench(
    'pending rename execute / 10 tables / 1000 rows',
    async () => {
      await state.retained.execute()
    },
    {
      time: 1000,
      warmupTime: 300,
      iterations: 20,
      throws: true,
      setup: async (task) => {
        await drainCleanup()
        state = await prepareRetainedRename(open)

        task.opts.beforeEach = async () => {
          await state.fixture.executor.execute({
            sql: 'alter table bench_rename rename column label to old_label',
            params: [],
          })

          assert.deepEqual(
            (await state.retained.plan()).steps.map((step) => step.kind),
            ['rename_column'],
          )
        }

        task.opts.afterEach = () => verifyRetainedRename(state)
      },
      teardown: () => queueCleanup(state.fixture.close),
    },
  )
}

describe('SQLite after column rename', () => {
  retainedRenameBenchmarks(sqliteFixture)
  pendingRenameBenchmark(sqliteFixture)
})

describe.skipIf(!process.env.POSTGRESQL_URL)('PostgreSQL after column rename', () => {
  retainedRenameBenchmarks(postgresFixture)
  pendingRenameBenchmark(postgresFixture)
})
