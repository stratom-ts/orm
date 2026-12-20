import type { LoweredDatabaseDefault } from '@/dialects'
import type {
  CanonicalIdentifier,
  CanonicalNamespaceSegment,
  CanonicalRelationIdentity,
} from '@/migrations'

/** Relation namespace addressed by a portable namespace step. */
type MigrationNamespaceTarget = Readonly<{
  kind: 'namespace'
  namespace: readonly CanonicalNamespaceSegment[]
}>

/** Whole relation addressed by a Migration Plan step. */
type MigrationRelationTarget = Readonly<{
  kind: 'relation'
  relation: CanonicalRelationIdentity
}>

/** One column of a relation addressed by a Migration Plan step. */
type MigrationColumnTarget = Readonly<{
  kind: 'column'
  relation: CanonicalRelationIdentity
  column: CanonicalIdentifier
}>

/** One index of a relation addressed by a Migration Plan step. */
type MigrationIndexTarget = Readonly<{
  kind: 'index'
  relation: CanonicalRelationIdentity
  index: CanonicalIdentifier
}>

/** Structured target every Migration Plan step addresses. */
type MigrationTarget =
  | MigrationNamespaceTarget
  | MigrationRelationTarget
  | MigrationColumnTarget
  | MigrationIndexTarget

/** Structured referenced column carried by a foreign-key payload. */
type MigrationColumnReference = Readonly<{
  relation: CanonicalRelationIdentity
  column: CanonicalIdentifier
  onDelete?: string
  onUpdate?: string
}>

/** Portable semantic desired-state Migration Plan step. */
type MigrationStep =
  | Readonly<{
      kind: 'rename_column'
      target: MigrationColumnTarget
      from: CanonicalIdentifier
    }>
  | Readonly<{
      kind: 'ensure_namespace'
      target: MigrationNamespaceTarget
    }>
  | Readonly<{
      kind: 'create_table'
      target: MigrationRelationTarget
    }>
  | Readonly<{
      kind: 'add_column'
      target: MigrationColumnTarget
      dataType: string
      notNull: boolean
      unique?: boolean
      databaseDefault?: LoweredDatabaseDefault
      generated?: 'always' | 'byDefault'
      autoIncrement?: boolean
    }>
  | Readonly<{
      kind: 'alter_column_type'
      target: MigrationColumnTarget
      dataType: string
    }>
  | Readonly<{
      kind: 'add_foreign_key'
      target: MigrationColumnTarget
      references: MigrationColumnReference
    }>
  | Readonly<{
      kind: 'add_unique_constraint'
      target: MigrationColumnTarget
    }>
  | Readonly<{
      kind: 'set_not_null'
      target: MigrationColumnTarget
    }>
  | Readonly<{
      kind: 'drop_not_null'
      target: MigrationColumnTarget
    }>
  | Readonly<{
      kind: 'create_index'
      target: MigrationIndexTarget
      columns: readonly CanonicalIdentifier[]
      unique: boolean
    }>
  | Readonly<{
      kind: 'drop_column'
      target: MigrationColumnTarget
    }>
  | Readonly<{
      kind: 'drop_table'
      target: MigrationRelationTarget
    }>
  | Readonly<{
      kind: 'drop_index'
      target: MigrationIndexTarget
    }>

type PlanningIssue = {
  identity: CanonicalRelationIdentity
  target: string
  property:
    | 'identifier'
    | 'invalid_desired_table'
    | 'duplicate_registered_table'
    | 'duplicate_catalog_table'
    | 'duplicate_catalog_column'
    | 'duplicate_catalog_index'
    | 'primary_key'
    | 'unique_constraint'
    | 'foreign_key'
    | 'default'
    | 'identity'
    | 'index_definition'
    | 'ambiguous_semantic_match'
    | 'unsupported_catalog_semantics'
    | 'opaque_catalog_object'
  message: string
  cause?: unknown
}

export type {
  MigrationNamespaceTarget,
  MigrationRelationTarget,
  MigrationColumnTarget,
  MigrationIndexTarget,
  MigrationTarget,
  MigrationColumnReference,
  MigrationStep,
  PlanningIssue,
}
