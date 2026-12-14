import { lowerPostgresDesiredSchema } from './lowerDesiredSchema'
import { normalizePostgresDataType } from './normalize'
import { inferPostgresColumnTypeFromFacts } from './storage'
import { assertSafePostgresDataType } from './validate'

/** PostgreSQL desired-schema lowering and physical type behavior. */
export const postgresSchema = {
  lowerDesiredSchema: lowerPostgresDesiredSchema,
  inferColumnType: inferPostgresColumnTypeFromFacts,
  normalizeDataType: normalizePostgresDataType,
  /** Uses the same allowlist and alias comparison as desired-schema lowering. */
  snapshotDataType: (dataType: string): string =>
    normalizePostgresDataType(assertSafePostgresDataType(dataType)),
  /** PostgreSQL identities require one of the supported integer types. */
  supportsSnapshotGeneration: (mode: string, dataType: string): boolean =>
    mode !== 'autoIncrement' && ['smallint', 'integer', 'bigint'].includes(dataType),
}
