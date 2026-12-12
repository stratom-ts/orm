import type { CreateDatabaseConfig } from '@/client'
import type { resolveDialect } from '@/dialects'
import type {
  CanonicalIdentifier,
  CanonicalNamespaceSegment,
  CanonicalRelationIdentity,
  NamespaceContext,
  NamespaceIdentifierInput,
} from '@/migrations/canonicalRelationIdentity'
import type { MigrationRelationShape } from '@/migrations/migrationOwnership'
import type { ReferentialAction } from '@/schemas/actions/types'

/** Registration inputs for offline capture. The writable namespace is always explicit. */
export type DesiredSchemaSnapshotOptions = Pick<
  CreateDatabaseConfig,
  'schemas' | 'naming' | 'map' | 'defaultNamespace' | 'migrationOwnership'
> &
  Readonly<{
    dialect: Parameters<typeof resolveDialect>[0]
    namespaceContext: NamespaceContext
  }>

/** Only public, value-free default semantics travel with the desired schema. */
export type DesiredSchemaSnapshotDefault =
  | Readonly<{ kind: 'none' }>
  | Readonly<{ kind: 'null' }>
  | Readonly<{
      kind: 'portableExpression'
      expression: 'currentTimestamp' | 'currentTime' | 'currentDate'
    }>
  | Readonly<{ kind: 'redacted'; comparison: 'unavailable' }>

/** Each property and identifier pair is one entry of the resolved column map. */
export type DesiredSchemaSnapshotColumn = Readonly<{
  property: string
  identifier: CanonicalIdentifier
  dataType: string
  notNull: boolean
  unique: boolean
  generation: 'always' | 'byDefault' | 'autoIncrement' | null
  databaseDefault: DesiredSchemaSnapshotDefault
  reference: Readonly<{
    relation: CanonicalRelationIdentity
    column: CanonicalIdentifier
    onDelete: ReferentialAction
    onUpdate: ReferentialAction
  }> | null
}>

/** Index member order and whether the name was authored affect reconciliation. */
export type DesiredSchemaSnapshotIndex = Readonly<{
  name: CanonicalIdentifier
  origin: 'explicit' | 'generated'
  columns: readonly CanonicalIdentifier[]
  unique: boolean
}>

/** A managed relation, including its effective ownership and ordered key members. */
export type DesiredSchemaSnapshotTable = Readonly<{
  identity: CanonicalRelationIdentity
  shape: MigrationRelationShape
  columns: readonly DesiredSchemaSnapshotColumn[]
  primaryKey: readonly CanonicalIdentifier[]
  indexes: readonly DesiredSchemaSnapshotIndex[]
}>

/** Versioned desired state only. No catalog evidence or execution authority is implied. */
export type DesiredSchemaSnapshot = Readonly<{
  formatVersion: 1
  dialect: Parameters<typeof resolveDialect>[0]
  profile: Readonly<{
    identityAdapter: string
    namespaceContext: NamespaceContext
    registrationDefault: readonly NamespaceIdentifierInput[] | null
  }>
  ownership: Readonly<{
    completeNamespaces: readonly (readonly CanonicalNamespaceSegment[])[]
    absentRelations: readonly CanonicalRelationIdentity[]
  }>
  tables: readonly DesiredSchemaSnapshotTable[]
}>

export type DesiredSchemaCompatibilityReason =
  | 'dialect'
  | 'identityAdapter'
  | 'namespaceContext'
  | 'registrationDefault'
  | 'columnMapping'
  | 'ownership'
  | 'redactedDefault'

/** Context compatibility and the availability of complete evidence are independent. */
export type DesiredSchemaCompatibility = Readonly<{
  declaredChangesCompatible: boolean
  baselineScopeCompatible: boolean
  comparison: 'available' | 'unavailable'
  reasons: readonly DesiredSchemaCompatibilityReason[]
}>
