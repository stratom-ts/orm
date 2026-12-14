import postgresql from 'db0/connectors/postgresql'
import { afterEach, expect } from 'vitest'

import type { Db, MigrateBuilder } from '@/index'
import { createDatabase, createDb0PostgresOperationSessionProvider } from '@/index'

import { runHistoryContract } from '../support/historyContract'
import { runReportContract } from '../support/reportContract'

import { useHistoryDatabase } from './postgresHistoryDatabase'

const fixture = useHistoryDatabase()
const clients: Db[] = []
afterEach(async () => {
  await Promise.all(clients.splice(0).map((db) => db.close()))
  await fixture.first().query('drop table if exists accounts')
})

const history: Parameters<typeof runHistoryContract>[0] = {
  reader: () =>
    createDb0PostgresOperationSessionProvider(postgresql({ url: fixture.url() })),
  client(config) {
    const db = createDatabase({
      ...config,
      connector: postgresql({ url: fixture.url() }),
    })

    clients.push(db)
    return db
  },
  stored: async () =>
    (
      await fixture
        .first()
        .query<Record<string, unknown>>(
          'select * from _stratom_history.runs order by ordinal',
        )
    ).rows,
  async resetTable() {
    await fixture.first().query('drop table accounts')
  },
  async replaceLatest(request, completion) {
    await fixture
      .first()
      .query(
        'update _stratom_history.runs set request = $1, completion = $2 where ordinal=2',
        [request, completion],
      )
  },
}

async function assertDropProtection(migration: MigrateBuilder) {
  expect(await migration.dryRun()).toMatchObject({
    preconditions: [
      { kind: 'column_has_only_nulls', target: { column: { spelling: 'email' } } },
    ],
  })

  await expect(migration.execute()).rejects.toMatchObject({
    stage: 'precondition',
    preconditionFailure: { reason: 'contains_non_null_values' },
  })
}

runHistoryContract(history)

runReportContract({
  ...history,
  historyNamespace: [{ role: 'schema', spelling: '_stratom_history' }],
  historyName: 'runs',
  assertDropProtection,
  async exec(sql) {
    await fixture.first().query(sql)
  },
  async storageExists() {
    const result = await fixture
      .first()
      .query<{ name: string | null }>(
        "select to_regnamespace('_stratom_history') as name",
      )

    return result.rows[0].name !== null
  },
})
