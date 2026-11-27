import assert from 'node:assert/strict'
import { bench, describe } from 'vitest'

import { planMigration } from '@/ddl/migrationPlan'
import type { TableHandle } from '@/index'
import { createCatalogRequest } from '@/migrations/migrationOwnership'
import { resolveColumnNames } from '@/schemas/physicalColumn'

import {
  drainCleanup,
  postgresFixture,
  queueCleanup,
  schemaGraph,
  sqliteFixture,
} from './migrationFixtures'

const sampling = { time: 1_000, warmupTime: 300, iterations: 20, throws: true }

/** Captures matching native storage once per benchmark cycle, outside timed iterations. */
async function matchingState(
  open: typeof sqliteFixture,
  schemas: readonly TableHandle[],
) {
  const fixture = await open(schemas)
  try {
    const { db, executor, dialect, registrationDefault } = fixture
    await db.migrate().execute()
    const request = createCatalogRequest(schemas, [], registrationDefault)
    const planning = {
      ...dialect.migration.planning,
      columnNames: resolveColumnNames(schemas, dialect),
    }

    const catalog = await dialect.catalog.introspectCatalog(executor, request)
    const planned = planMigration(schemas, catalog, planning, { registrationDefault })
    assert.deepEqual(planned.plan.steps, [])
    assert.deepEqual((await db.migrate().plan()).steps, [])
    const lowered = dialect.migration.lower(planned, planned.profile)
    assert.equal(lowered.issues, undefined)
    assert.deepEqual(lowered.program.actions, [])
    return { fixture, request, planning, catalog, planned }
  } catch (cause) {
    await fixture.close()
    throw cause
  }
}

/** Registers identical stage measurements for both production dialects. */
function matchingBenchmarks(open: typeof sqliteFixture, count: number) {
  const schemas = schemaGraph(count)
  let state: Awaited<ReturnType<typeof matchingState>>
  // Vitest benchmark mode uses Tinybench cycle hooks, rather than test-suite hooks.
  const options = {
    ...sampling,
    setup: async () => {
      await drainCleanup()
      state = await matchingState(open, schemas)
    },
    teardown: () => {
      queueCleanup(state.fixture.close)
    },
  }

  bench(
    'catalog inspection (native SQL + decoding + consistency checks)',
    async () => {
      const { fixture, request } = state
      await fixture.dialect.catalog.introspectCatalog(fixture.executor, request)
    },
    options,
  )

  bench(
    'planning (captured catalog, no SQL)',
    () => {
      planMigration(schemas, state.catalog, state.planning, {
        registrationDefault: state.fixture.registrationDefault,
      })
    },
    options,
  )

  bench(
    'lowering (captured plan, no SQL)',
    () => {
      state.fixture.dialect.migration.lower(state.planned, state.planned.profile)
    },
    options,
  )

  for (const method of ['plan', 'dryRun', 'execute'] as const)
    bench(
      `public ${method}()`,
      async () => {
        await state.fixture.db.migrate()[method]()
      },
      options,
    )
}

for (const count of [1, 10, 50]) {
  describe(`SQLite matching schema / ${count} tables`, () => {
    matchingBenchmarks(sqliteFixture, count)
  })

  describe.skipIf(!process.env.POSTGRESQL_URL)(
    `PostgreSQL matching schema / ${count} tables`,
    () => {
      matchingBenchmarks(postgresFixture, count)
    },
  )
}
