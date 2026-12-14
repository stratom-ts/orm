import { lowerSqliteDesiredSchema } from './lowerDesiredSchema'
import { normalizeSqliteDataType } from './normalize'
import { inferSqliteColumnTypeFromFacts } from './storage'
import { assertSafeSqliteDataType } from './validate'

/** SQLite desired-schema lowering and physical type behavior. */
export const sqliteSchema = {
  lowerDesiredSchema: lowerSqliteDesiredSchema,
  inferColumnType: inferSqliteColumnTypeFromFacts,
  normalizeDataType: normalizeSqliteDataType,
  /** Preserve declared storage, including the exact INTEGER rowid distinction. */
  snapshotDataType: (dataType: string): string =>
    assertSafeSqliteDataType(dataType)
      .toUpperCase()
      .replace(/\s+/g, ' ')
      .replace(/\s*([(),])\s*/g, '$1'),
  /** SQLite supports generation only on an exact INTEGER single-column key. */
  supportsSnapshotGeneration: (
    mode: string,
    dataType: string,
    singlePrimaryKey: boolean,
  ): boolean => mode === 'autoIncrement' && singlePrimaryKey && dataType === 'INTEGER',
}
