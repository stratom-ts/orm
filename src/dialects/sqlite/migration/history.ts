import type { HistoryStorage, HistoryStorageState } from '@/migrations/history/storage'
import {
  assertHistoryStorageReady,
  createHistoryStorage,
} from '@/migrations/history/storage'
import type { Executor } from '@/query'

import { address, quoteSqliteIdentifier } from './sql'

const sqliteHistoryTableName = '__stratom_migration_history'
const table = address(sqliteHistoryTableName)

// SQLite removes the database qualifier and normalizes CREATE TABLE in sqlite_schema.
// Keep the rest byte-stable. Changing this definition requires a storage upgrade.
const definition = `(
  ordinal integer constraint "stratom_history_v1" primary key,
  run_id text not null,
  scope_key text not null,
  request text not null,
  progress text,
  completion text
) strict`

const storedDefinition = `CREATE TABLE ${quoteSqliteIdentifier(sqliteHistoryTableName)} ${definition}`

/** TEMP triggers can intercept writes even when the target is explicitly qualified. */
async function hasTemporaryTrigger(
  executor: Pick<Executor, 'execute'>,
): Promise<boolean> {
  const databases = await executor.execute(
    { sql: 'pragma database_list', params: [] },
    { source: 'catalog' },
  )

  // Querying temp.sqlite_schema would itself open the temporary database.
  if (!databases.some((row) => (row as { name: string }).name === 'temp')) return false

  const triggers = await executor.execute(
    {
      sql: "select 1 from temp.sqlite_schema where type = 'trigger' and tbl_name = ? collate nocase",
      params: [sqliteHistoryTableName],
    },
    { source: 'catalog' },
  )

  return triggers.length > 0
}

/** Catalog observation supplies its own consistency-checked main.sqlite_schema rows. */
async function inspectSqliteHistoryRows(
  executor: Pick<Executor, 'execute'>,
  rows: readonly unknown[],
): Promise<HistoryStorageState> {
  if (rows.length === 0) return 'missing'

  const row = rows[0] as Record<string, unknown>

  if (
    rows.length !== 1 ||
    row.type !== 'table' ||
    row.name !== sqliteHistoryTableName ||
    row.tbl_name !== sqliteHistoryTableName ||
    typeof row.sql !== 'string' ||
    (await hasTemporaryTrigger(executor))
  )
    return 'collision'

  if (row.sql === storedDefinition) return 'ready'

  const normalized = row.sql.replace(
    /constraint "stratom_history_v\d+"/,
    'constraint "stratom_history_v1"',
  )

  return normalized === storedDefinition ? 'incompatible' : 'collision'
}

/** Proves the complete table declaration and rules out every attached index or trigger. */
async function inspect(
  executor: Pick<Executor, 'execute'>,
): Promise<HistoryStorageState> {
  const rows = await executor.execute(
    {
      sql: 'select type, name, tbl_name, sql from main.sqlite_schema where name = ? collate nocase or tbl_name = ? collate nocase',
      params: [sqliteHistoryTableName, sqliteHistoryTableName],
    },
    { source: 'catalog' },
  )

  return inspectSqliteHistoryRows(executor, rows)
}

const sqliteHistoryStorage: HistoryStorage = createHistoryStorage({
  inspect,
  readSql: `select cast(h.ordinal as text) as ordinal, run_id, request, progress, completion
            from ${table} h where scope_key = ? order by h.ordinal`,
  latestSql: `select cast(h.ordinal as text) as ordinal, run_id, completion
              from ${table} h where scope_key = ? order by h.ordinal desc limit 1`,
  reserveSql: `insert into ${table} (run_id, scope_key, request)
               values (?, ?, ?) returning cast(ordinal as text) as ordinal`,
  updateSql: (field) => `update ${table} set ${field} = ?
                         where scope_key = ? and ordinal = ? and run_id = ?
                         and completion is null`,
})

/** The caller holds BEGIN IMMEDIATE from inspection through reservation. */
async function initializeSqliteHistory(executor: Executor): Promise<void> {
  let state = await inspect(executor)

  if (state === 'missing') {
    await executor.run(
      { sql: `create table ${table} ${definition}`, params: [] },
      { source: 'ddl' },
    )

    state = await inspect(executor)
  }

  assertHistoryStorageReady(state)
}

export {
  initializeSqliteHistory,
  inspectSqliteHistoryRows,
  sqliteHistoryStorage,
  sqliteHistoryTableName,
}
