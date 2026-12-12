import type {
  CanonicalIdentifier,
  CanonicalRelationIdentity,
} from '@/migrations/canonicalRelationIdentity'
import type { MigrationRelationShape } from '@/migrations/migrationOwnership'

import type {
  DesiredSchemaCompatibility,
  DesiredSchemaSnapshotColumn,
  DesiredSchemaSnapshotIndex,
  DesiredSchemaSnapshotTable,
} from './desiredSchemaSnapshotTypes'
import type {
  MigrationColumnTarget,
  MigrationIndexTarget,
  MigrationNamespaceTarget,
  MigrationRelationTarget,
} from './migrationPlan'

/** Explicit physical names on one registered relation. No stored lineage is implied. */
type DesiredSchemaRename = Readonly<{
  relation: CanonicalRelationIdentity
  from: string
  to: string
}>

type DesiredSchemaComparisonOptions = Readonly<{
  renames?: readonly DesiredSchemaRename[]
}>

type Presence<Target, Property, Value> = Readonly<
  { target: Target; property: Property } & (
    | { kind: 'added'; before: null; after: Value }
    | { kind: 'removed'; before: Value; after: null }
  )
>

type Change<Target, Property, Value> = Readonly<{
  target: Target
  property: Property
  kind: 'changed'
  before: Value
  after: Value
}>

type ColumnProperty = Exclude<
  keyof DesiredSchemaSnapshotColumn,
  'identifier' | 'property'
>

type ColumnChange = {
  [P in ColumnProperty]: Change<MigrationColumnTarget, P, DesiredSchemaSnapshotColumn[P]>
}[ColumnProperty]

type Mapping = Pick<DesiredSchemaSnapshotColumn, 'property' | 'identifier'>

/** Observable declaration differences, independent of whether a migration is supported. */
type DesiredSchemaDifference =
  | Presence<MigrationRelationTarget, 'relation', DesiredSchemaSnapshotTable>
  | Presence<MigrationColumnTarget, 'column', DesiredSchemaSnapshotColumn>
  | Presence<MigrationIndexTarget, 'index', DesiredSchemaSnapshotIndex>
  | Change<MigrationIndexTarget, 'index', DesiredSchemaSnapshotIndex>
  | Change<MigrationRelationTarget, 'primaryKey', readonly CanonicalIdentifier[]>
  | Change<MigrationColumnTarget, 'columnMapping', Mapping>
  | Change<MigrationRelationTarget, 'ownership', MigrationRelationShape | 'absent' | null>
  | Change<MigrationNamespaceTarget, 'ownership', 'completeNamespace' | null>
  | ColumnChange
  | Readonly<{
      target: MigrationColumnTarget
      property: 'column'
      kind: 'renamed'
      before: CanonicalIdentifier
      after: CanonicalIdentifier
    }>

type UnavailableIssue =
  | Readonly<{
      code: 'invalidSnapshot' | 'unsupportedFormat'
      input: 'previous' | 'current'
    }>
  | Readonly<{ code: 'incompatibleEnvironment' | 'invalidRename' }>

type RedactedIssue = Readonly<{ code: 'redactedDefault'; target: MigrationColumnTarget }>

type DesiredSchemaComparisonIssue = UnavailableIssue | RedactedIssue

/** Only a complete result with no differences establishes equivalent declarations. */
type DesiredSchemaComparison =
  | Readonly<{
      status: 'complete'
      compatibility: DesiredSchemaCompatibility
      differences: readonly DesiredSchemaDifference[]
      issues: readonly []
    }>
  | Readonly<{
      status: 'incomplete'
      compatibility: DesiredSchemaCompatibility
      differences: readonly DesiredSchemaDifference[]
      issues: readonly RedactedIssue[]
    }>
  | Readonly<{
      status: 'unavailable'
      compatibility: DesiredSchemaCompatibility | null
      differences: readonly []
      issues: readonly UnavailableIssue[]
    }>

export type {
  DesiredSchemaComparison,
  DesiredSchemaComparisonIssue,
  DesiredSchemaComparisonOptions,
  DesiredSchemaDifference,
  DesiredSchemaRename,
}
