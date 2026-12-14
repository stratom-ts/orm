import postgresql from 'db0/connectors/postgresql'
import { afterEach } from 'vitest'

import type { Db } from '@/index'
import { createDatabase, createDb0PostgresOperationSessionProvider } from '@/index'

import { runHistoryContract } from '../support/historyContract'

import { useHistoryDatabase } from './postgresHistoryDatabase'

const fixture = useHistoryDatabase()
const clients: Db[] = []
afterEach(async () => {
  await Promise.all(clients.splice(0).map((db) => db.close()))
  await fixture.first().query('drop table if exists accounts')
})

runHistoryContract({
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
})
