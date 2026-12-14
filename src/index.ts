export type { ColumnNamingContext, ColumnNamingFunction } from './naming'
export * from './client'
export { createMigratedDatabase } from './createMigratedDatabase'
export * from '@/schemas'
export * from '@/types'
export {
  DriverError,
  InvariantError,
  MigrationError,
  QueryError,
  SchemaError,
  ValidationError,
  isErrorTag,
  isStratomError,
} from '@/utils/error'
export type {
  DriverErrorClassification,
  DriverErrorClassifier,
  DriverErrorKind,
  MigrationCleanupFailure,
  MigrationExecutionOutcome,
  MigrationExecutionStage,
  StratomError,
  ValidationOperation,
} from '@/utils/error'
export type {
  MigrationCapabilityCode,
  MigrationCapabilityIssue,
} from '@/ddl/migrationProgram'
export * from '@/dialects'
export { alias, defineTable, isTableHandle } from './defineTable'
export type {
  DeleteBuilder,
  ExcludedRef,
  ExpressionBuilder,
  InsertBuilder,
  InsertConflictBuilder,
  InsertValuesBuilder,
  QueryBuilder,
  CompoundSelectBuilder,
  SelectBuilder,
  UpdateBuilder,
  UpdateSetBuilder,
  WriteResult,
} from '@/query'
export {
  scalar,
  inQuery,
  exists,
  outer,
  and,
  count,
  countAll,
  dateTrunc,
  eb,
  eq,
  gt,
  gte,
  length,
  lower,
  lt,
  lte,
  max,
  min,
  neq,
  not,
  now,
  or,
  sum,
  upper,
  excluded,
} from '@/query'
export type {
  DialectMigrationAdapter,
  MigrateBuilder,
  MigrationAllow,
  MigrationColumnReference,
  MigrationColumnTarget,
  MigrationExecuteOptions,
  MigrationIndexTarget,
  MigrationNamespaceTarget,
  MigrationPlan,
  MigrationPlanningContext,
  MigrationPolicyProfile,
  MigrationDryRun,
  MigrationDryRunAction,
  MigrationDryRunStatement,
  MigrationRelationTarget,
  MigrationStep,
  MigrationTarget,
} from '@/ddl'
export type {
  CanonicalIdentifier,
  CanonicalNamespaceSegment,
  CanonicalRelationIdentity,
  NamespaceContext,
} from '@/migrations/canonicalRelationIdentity'
export {
  type OperationSession,
  type OperationSessionDisposition,
  type OperationSessionIdentity,
  type OperationSessionProvider,
} from '@/operations'
export type {
  MigrationOwnershipDeclaration,
  MigrationOwnershipRelation,
  MigrationRelationShape,
} from '@/migrations/migrationOwnership'

export type { CompiledQuery as ExecutableQuery } from '@/query/compiled'
export type { SqlTag, SqlFragment } from './sql'

export { after, before, type OrderTerm } from './query/keyset'
export type { NestedProjection, NestedResult } from './query/nested'

export { add, type Addition, type UpdatePatch } from './query/arithmetic'

export type { MigrationColumnRename } from './ddl/renameColumn'

export { createDesiredSchemaSnapshot } from './ddl/desiredSchemaSnapshot'
export {
  desiredSchemaChecksum,
  parseDesiredSchemaSnapshot,
  serializeDesiredSchemaSnapshot,
} from './ddl/desiredSchemaSnapshotCodec'
export { checkDesiredSchemaCompatibility } from './ddl/desiredSchemaCompatibility'
export type * from './ddl/desiredSchemaSnapshotTypes'
export type * from './ddl/migrationHistoryTypes'
export type { MigrationReport } from './ddl/migrationReport'
export type {
  DriftDifference,
  DriftIssue,
  DriftProperty,
  SchemaDrift,
} from './ddl/schemaDriftTypes'
export { compareDesiredSchemas } from './ddl/declaredChanges'
export type * from './ddl/declaredChangesTypes'
export {
  generateMigrationReview,
  type MigrationReviewEntry,
  type MigrationReviewInput,
  type MigrationReviewResult,
} from './ddl/migrationReviewArtifact'

export type { CteOptions } from './query/cte'

export type { Cursor, BatchOptions, CursorOptions, StreamOptions } from './query/cursor'
