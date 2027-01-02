export * from './client'
export * from './ddl'
export * from './dialects'
export type {
  CanonicalIdentifier,
  CanonicalNamespaceSegment,
  CanonicalRelationIdentity,
  MigrationOwnershipDeclaration,
  MigrationOwnershipRelation,
  MigrationRelationShape,
  NamespaceContext,
} from './migrations'
export type { ColumnNamingContext, ColumnNamingFunction } from './naming'
export type {
  OperationSession,
  OperationSessionDisposition,
  OperationSessionIdentity,
  OperationSessionProvider,
} from './operations'
export {
  QUERY_CHANNEL,
  add,
  after,
  and,
  before,
  count,
  countAll,
  dateTrunc,
  eb,
  eq,
  excluded,
  exists,
  gt,
  gte,
  inQuery,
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
  outer,
  scalar,
  sum,
  upper,
} from './query'
export type {
  Addition,
  BatchOptions,
  CompoundSelectBuilder,
  CteOptions,
  Cursor,
  CursorOptions,
  DeleteBuilder,
  ExcludedRef,
  ExecutableQuery,
  ExpressionBuilder,
  InsertBuilder,
  InsertConflictBuilder,
  InsertValuesBuilder,
  NestedProjection,
  NestedResult,
  OrderTerm,
  QueryBuilder,
  QueryEvent,
  QuerySource,
  SelectBuilder,
  StreamOptions,
  TracingOptions,
  UpdateBuilder,
  UpdatePatch,
  UpdateSetBuilder,
  ValueMapConfig,
  WriteResult,
} from './query'
export * from './schema'
export type { SqlFragment, SqlTag } from './sql'
export {
  DriverError,
  InvariantError,
  MigrationError,
  QueryError,
  ValidationError,
  StorageCodecError,
  isErrorTag,
  isStratomError,
} from './utils'
export type {
  DriverErrorClassification,
  DriverErrorClassifier,
  DriverErrorKind,
  MigrationCleanupFailure,
  MigrationExecutionOutcome,
  MigrationExecutionStage,
  StratomError,
  ValidationOperation,
} from './utils'

export type { TypedTable as NativeTableHandle } from './types/tableHandle'

export type { RelationForNamespace } from './defineTable'
