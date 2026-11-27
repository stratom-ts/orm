import assert from 'node:assert/strict'
import { tracingChannel } from 'node:diagnostics_channel'
import { mkdir, writeFile } from 'node:fs/promises'
import { nullable, string } from 'valibot'
import { bench, describe } from 'vitest'

import { planMigration } from '@/ddl/migrationPlan'
import type { QueryEvent } from '@/index'
import { QUERY_CHANNEL, defineTable, withTracing } from '@/index'
import { createCatalogRequest } from '@/migrations/migrationOwnership'
import { resolveColumnNames } from '@/schemas/physicalColumn'

import {
  drainCleanup,
  postgresFixture,
  queueCleanup,
  schemaGraph,
  sqliteFixture,
} from './migrationFixtures'

const Changed = defineTable(
  'bench_scaled_change',
  {
    id: string(),
    label: string(),
    added: nullable(string()),
  },
  { primaryKey: 'id' },
)

const expected = Array.from({ length: 1000 }, (_, i) => ({
  id: `row_${i}`,
  label: `value_${i}`,
  added: null,
})).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

const profiles: unknown[] = []

/** Opens a matching graph plus populated storage that lacks one desired nullable column. */
async function prepare(open: typeof sqliteFixture, count: number) {
  const schemas = [Changed, ...schemaGraph(count - 1)]
  const fixture = await open(schemas)
  try {
    await fixture.db.migrate().execute()

    await fixture.executor.execute({
      sql: `insert into bench_scaled_change (id,label) values ${expected.map((row) => `('${row.id}','${row.label}')`).join(',')}`,
      params: [],
    })

    await reset(fixture)
    const request = createCatalogRequest(schemas, [], fixture.registrationDefault)
    const catalog = await fixture.dialect.catalog.introspectCatalog(
      fixture.executor,
      request,
    )

    const planning = {
      ...fixture.dialect.migration.planning,
      columnNames: resolveColumnNames(schemas, fixture.dialect),
    }

    const planned = planMigration(schemas, catalog, planning, {
      registrationDefault: fixture.registrationDefault,
    })

    assert.deepEqual(
      planned.plan.steps.map((step) => step.kind),
      ['add_column'],
    )

    return { fixture, schemas, request, catalog, planning }
  } catch (cause) {
    await fixture.close()
    throw cause
  }
}

/** Makes every timed execution perform real DDL rather than converge once. */
async function reset(fixture: Awaited<ReturnType<typeof sqliteFixture>>) {
  await fixture.executor.execute({
    sql: 'alter table bench_scaled_change drop column added',
    params: [],
  })
}

/** Verifies all stored values and convergence outside the measured operation. */
async function verify(fixture: Awaited<ReturnType<typeof sqliteFixture>>) {
  assert.deepEqual((await fixture.db.migrate().plan()).steps, [])
  const rows = await fixture.executor.execute({
    sql: 'select id,label,added from bench_scaled_change order by id',
    params: [],
  })

  assert.deepEqual(
    rows.map((row) => ({ ...(row as Record<string, unknown>) })),
    expected,
  )
}

/** Captures physical call counts and time on a separate, untimed public execution. */
async function profile(
  fixture: Awaited<ReturnType<typeof sqliteFixture>>,
  count: number,
) {
  const events: QueryEvent[] = []
  const channel = tracingChannel(QUERY_CHANNEL)
  const handlers = { asyncEnd: (event: unknown) => events.push(event as QueryEvent) }
  channel.subscribe(handlers)
  const start = performance.now()

  try {
    await withTracing(fixture.db).migrate().execute()
  } finally {
    channel.unsubscribe(handlers)
  }

  const elapsedMs = performance.now() - start
  assert.ok(events.length > 0)

  profiles.push({
    dialect: fixture.dialect.id,
    tables: count,
    elapsedMs,
    calls: events.map((event) => ({
      source: event.source,
      sql: event.query,
      durationMs: event.durationMs,
    })),
  })

  await mkdir('.benchmarks', { recursive: true })

  await writeFile(
    '.benchmarks/migration-scaling-profile.json',
    JSON.stringify(profiles, null, 2),
  )

  await verify(fixture)
  await reset(fixture)
}

/** Measures catalog acquisition, pure planning, and an actual change at each graph size. */
function scalingBenchmarks(open: typeof sqliteFixture, count: number) {
  for (const stage of ['catalog', 'planning', 'execute add column'] as const) {
    let state: Awaited<ReturnType<typeof prepare>>
    bench(
      stage,
      async () => {
        const { fixture, schemas, request, catalog, planning } = state

        if (stage === 'catalog')
          await fixture.dialect.catalog.introspectCatalog(fixture.executor, request)
        else if (stage === 'planning')
          planMigration(schemas, catalog, planning, {
            registrationDefault: fixture.registrationDefault,
          })
        else await fixture.db.migrate().execute()
      },
      {
        time: 1000,
        warmupTime: 300,
        iterations: 20,
        throws: true,
        setup: async (task) => {
          await drainCleanup()
          state = await prepare(open, count)
          queueCleanup(state.fixture.close)

          if (stage === 'execute add column') {
            await profile(state.fixture, count)

            task.opts.afterEach = async () => {
              await verify(state.fixture)
              await reset(state.fixture)
            }
          }
        },
      },
    )
  }
}

for (const count of [10, 50, 100]) {
  describe(`SQLite scaling / ${count} tables`, () => {
    scalingBenchmarks(sqliteFixture, count)
  })

  describe.skipIf(!process.env.POSTGRESQL_URL)(
    `PostgreSQL scaling / ${count} tables`,
    () => {
      scalingBenchmarks(postgresFixture, count)
    },
  )
}
