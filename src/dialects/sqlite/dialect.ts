import { defineDialect } from '../defineDialect'

import { sqliteCatalog } from './catalog'
import { sqliteClassifyDriverError } from './classifyDriverError'
import { sqliteIdentity } from './identity'
import { executeSqliteMigration, lowerSqliteMigrationPlan } from './migration'
import { sqliteHistoryStorage } from './migration/history'
import { sqliteNaming } from './naming'
import { sqliteOperations } from './operations'
import { sqliteQuery } from './query'
import { sqliteSchema } from './schema'

/** Complete SQLite >=3.37 member for the exact db0 0.4.0 node-sqlite connector. */
export const sqliteDialect = /* @__PURE__ */ defineDialect({
  id: 'sqlite',
  classifyDriverError: sqliteClassifyDriverError,
  identity: sqliteIdentity,
  naming: sqliteNaming,
  schema: sqliteSchema,
  query: sqliteQuery,
  catalog: sqliteCatalog,
  operations: sqliteOperations,
  history: {
    storage: sqliteHistoryStorage,
    beginRead: { sql: 'begin', params: [] },
  },
  lower: lowerSqliteMigrationPlan,
  execute: executeSqliteMigration,
})
