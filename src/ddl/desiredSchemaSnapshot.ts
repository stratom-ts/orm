import { isTableHandle } from '@/defineTable'
import { resolveDialect } from '@/dialects'
import type {
  Dialect,
  LoweredDatabaseDefault,
  LoweredDesiredColumn,
  LoweredDesiredTable,
} from '@/dialects/types'
import type { CanonicalRelationIdentityModule } from '@/migrations/canonicalRelationIdentity'
import type { ResolvedMigrationOwnership } from '@/migrations/migrationOwnership'
import { resolveMigrationOwnership } from '@/migrations/migrationOwnership'
import { createValueMapper } from '@/query/mapping'
import { validateRelationInput } from '@/schemas/actions/relation'
import type { ResolvedColumnNames } from '@/schemas/physicalColumn'
import { columnNamesFingerprint, resolveColumnNames } from '@/schemas/physicalColumn'
import { SchemaError, isErrorTag } from '@/utils/error'

import { bindDesiredSchema, lowerDesiredSchema } from './desiredSchema'
import {
  validateDesiredSchemaSnapshot,
  validateSnapshotNamespaceContext,
} from './desiredSchemaSnapshotCodec'
import type {
  DesiredSchemaSnapshot,
  DesiredSchemaSnapshotDefault,
  DesiredSchemaSnapshotOptions,
} from './desiredSchemaSnapshotTypes'
import type { MigrationSemanticProfile } from './migrationPlan'
import { desiredIndexes, normalizeAction, validateDesiredNames } from './migrationPlan'

/** A live migration can supply its existing registrations without invoking naming again. */
type ResolvedDesiredSchemaSnapshotOptions = Readonly<{
  dialect: Dialect
  profile: MigrationSemanticProfile
  identities: CanonicalRelationIdentityModule
  tables: readonly LoweredDesiredTable[]
  columnNames: ResolvedColumnNames
  ownership: ResolvedMigrationOwnership
}>

/** Never retain raw SQL, normalized literal expressions, or digests of their values. */
function snapshotDefault(value?: LoweredDatabaseDefault): DesiredSchemaSnapshotDefault {
  if (!value) return { kind: 'none' }

  // Catalog normalization can erase casts, including quoted type names. Only
  // recognize a bare keyword, optionally parenthesized, as public evidence.
  if (!/^[a-z_()\s]+$/i.test(value.sql))
    return { kind: 'redacted', comparison: 'unavailable' }

  switch (value.normalized.toLowerCase()) {
    case 'null':
      return { kind: 'null' }
    case 'current_timestamp':
      return { kind: 'portableExpression', expression: 'currentTimestamp' }
    case 'current_time':
      return { kind: 'portableExpression', expression: 'currentTime' }
    case 'current_date':
      return { kind: 'portableExpression', expression: 'currentDate' }
    default:
      return { kind: 'redacted', comparison: 'unavailable' }
  }
}

/** Select only managed storage properties, leaving the lowered DDL graph private. */
function snapshotColumn(
  column: LoweredDesiredColumn,
  properties: ReadonlyMap<string, string>,
  dialect: Dialect,
) {
  const { identifier, reference } = column
  const property = properties.get(identifier.spelling)

  if (property === undefined || !dialect.schema.snapshotDataType)
    throw new SchemaError({ message: 'Unresolved desired schema snapshot column' })

  return {
    property,
    identifier,
    dataType: dialect.schema.snapshotDataType(column.dataType),
    notNull: column.notNull,
    unique: column.unique,
    generation: column.generated ?? (column.autoIncrement ? 'autoIncrement' : null),
    databaseDefault: snapshotDefault(column.databaseDefault),
    reference: reference
      ? {
          relation: reference.relation,
          column: reference.column,
          onDelete: normalizeAction(reference.onDelete),
          onUpdate: normalizeAction(reference.onUpdate),
        }
      : null,
  }
}

/** Join the exact resolved physical spelling to its corresponding application property. */
function snapshotTable(
  table: LoweredDesiredTable,
  options: ResolvedDesiredSchemaSnapshotOptions,
) {
  const { dialect, identities, columnNames, ownership } = options
  const { handle, identity, primaryKey } = table
  const properties = new Map(
    Object.keys(handle.getSchema().entries).map((property) => [
      columnNames(handle, property),
      property,
    ]),
  )

  if (properties.size !== table.columns.length)
    throw new SchemaError({ message: 'Incomplete desired schema snapshot column map' })

  return {
    identity,
    shape: ownership.relationShape(identity),
    columns: table.columns.map((column) => snapshotColumn(column, properties, dialect)),
    primaryKey,
    indexes: desiredIndexes(handle, identity, dialect.naming, identities, columnNames),
  }
}

/** Schema and lowering diagnostics can contain literal values. Keep defects intact. */
function snapshotBoundary<T>(operation: () => T): T {
  try {
    return operation()
  } catch (cause) {
    if (
      isErrorTag(cause, 'SchemaError') ||
      isErrorTag(cause, 'QueryError') ||
      (isErrorTag(cause, 'MigrationError') && !cause.defect)
    ) {
      throw new SchemaError({
        message: 'Invalid desired schema snapshot registration, namespace or ownership',
      })
    }

    throw cause
  }
}

/** Project a run's resolved inputs without catalog access, SQL, or policy decisions. */
function projectDesiredSchemaSnapshot(
  options: ResolvedDesiredSchemaSnapshotOptions,
): DesiredSchemaSnapshot {
  return snapshotBoundary(() => {
    const { dialect, profile, identities, ownership, tables, columnNames } = options
    const { identityAdapter, namespaceContext, registrationDefault } = profile
    validateSnapshotNamespaceContext(dialect, namespaceContext)

    if (
      profile.columnNamesFingerprint !== undefined &&
      profile.columnNamesFingerprint !==
        columnNamesFingerprint(
          tables.map((table) => table.handle),
          identities,
          columnNames,
        )
    ) {
      throw new SchemaError({ message: 'Desired schema snapshot column map mismatch' })
    }

    return validateDesiredSchemaSnapshot({
      formatVersion: 1,
      dialect: dialect.id,
      profile: {
        identityAdapter,
        namespaceContext,
        registrationDefault: registrationDefault?.length
          ? identities
              .resolveNamespace(registrationDefault)
              .map(({ role, identifier }) => ({
                role,
                spelling: identifier.spelling,
              }))
          : null,
      },
      ownership: {
        completeNamespaces: ownership.completeNamespaces,
        absentRelations: ownership.absentRelations,
      },
      tables: tables.map((table) => snapshotTable(table, options)),
    })
  })
}

/** Resolve the same physical names, value contracts and ownership as a client offline. */
function resolveSnapshotRegistration(
  options: DesiredSchemaSnapshotOptions,
): ResolvedDesiredSchemaSnapshotOptions {
  const {
    schemas,
    namespaceContext,
    defaultNamespace: registrationDefault,
    map,
  } = options

  const dialect = resolveDialect(options.dialect)
  validateSnapshotNamespaceContext(dialect, namespaceContext)

  if (!Array.isArray(schemas) || !schemas.every(isTableHandle))
    throw new SchemaError({ message: 'Expected registered table handles' })

  validateRelationInput({ relation: 'registration', namespace: registrationDefault })
  const identities = dialect.identity.create({
    context: namespaceContext,
    registrationDefault,
  })

  const columnNames = resolveColumnNames(schemas, dialect, options.naming?.columns)
  const query = dialect.query.resolve(schemas, { columnNames, registrationDefault })
  createValueMapper(dialect, map, schemas, query)
  validateDesiredNames(schemas, identities, dialect.naming)

  const { tables } = lowerDesiredSchema(
    schemas,
    identities,
    bindDesiredSchema(dialect.migration.planning.schema, map),
    undefined,
    columnNames,
  )

  const ownership = resolveMigrationOwnership(
    schemas,
    options.migrationOwnership ?? [],
    identities,
  )

  return {
    dialect,
    profile: {
      identityAdapter: dialect.identity.id,
      namespaceContext,
      registrationDefault,
    },
    identities,
    tables,
    columnNames,
    ownership,
  }
}

/**
 * Captures managed schema declarations using an explicit offline writable namespace.
 * No connector, catalog observation or migration policy is required.
 */
function createDesiredSchemaSnapshot(
  options: DesiredSchemaSnapshotOptions,
): DesiredSchemaSnapshot {
  const registration = snapshotBoundary(() => resolveSnapshotRegistration(options))
  return projectDesiredSchemaSnapshot(registration)
}

export type { ResolvedDesiredSchemaSnapshotOptions }
export { createDesiredSchemaSnapshot, projectDesiredSchemaSnapshot, snapshotDefault }
