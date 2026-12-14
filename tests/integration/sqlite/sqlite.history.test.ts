import nodeSqliteConnector from 'db0/connectors/node-sqlite'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect } from 'vitest'

import { createDb0NodeSqliteOperationSessionProvider } from '@/dialects/sqlite/operationSession'
import type { Db, MigrateBuilder } from '@/index'
import { createDatabase } from '@/index'

import { runHistoryContract } from '../support/historyContract'
import { runReportContract } from '../support/reportContract'

import { createSqliteFileScope } from './sqliteNativeLifetime'

const files = createSqliteFileScope()
let path: string
let admin: DatabaseSync
const clients: Db[] = []

beforeEach(() => {
  path = files.filePath()
  admin = new DatabaseSync(path)
})

afterEach(async () => {
  admin.close()
  await Promise.all(clients.splice(0).map((db) => db.close()))
  files.cleanup()
})

const history: Parameters<typeof runHistoryContract>[0] = {
  reader() {
    // Allow the other session to commit while this read snapshot remains open.
    admin.exec('pragma journal_mode=wal')
    return createDb0NodeSqliteOperationSessionProvider(nodeSqliteConnector({ path }))
  },
  client(config) {
    const db = createDatabase({ ...config, connector: nodeSqliteConnector({ path }) })
    clients.push(db)
    return db
  },
  stored: async () =>
    admin
      .prepare('select * from main.__stratom_migration_history order by ordinal')
      .all(),
  async resetTable() {
    admin.exec('drop table accounts')
  },
  async replaceLatest(request, completion) {
    admin
      .prepare(
        'update main.__stratom_migration_history set request = ?, completion = ? where ordinal=2',
      )
      .run(request, completion)
  },
}

async function assertDropProtection(migration: MigrateBuilder) {
  const guard = /complete main namespace dependency evidence/
  await expect(migration.dryRun()).rejects.toThrow(guard)
  await expect(migration.execute()).rejects.toThrow(guard)
}

runHistoryContract(history)

runReportContract({
  ...history,
  historyNamespace: [{ role: 'database', spelling: 'main' }],
  historyName: '__stratom_migration_history',
  assertDropProtection,
  async exec(sql) {
    admin.exec(sql)
  },
  async storageExists() {
    return (
      admin
        .prepare(
          "select 1 from main.sqlite_schema where name = '__stratom_migration_history'",
        )
        .all().length > 0
    )
  },
})
