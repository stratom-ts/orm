import type { Dialect } from '@/dialects'
import type {
  CanonicalIdentifier,
  CanonicalNamespaceSegment,
  CanonicalRelationIdentity,
  CanonicalRelationIdentityModule,
} from '@/migrations/canonicalRelationIdentity'
import type { PhysicalNameRegistry } from '@/migrations/physicalNaming'
import { SchemaError } from '@/utils/error'

import type {
  DesiredSchemaSnapshot,
  DesiredSchemaSnapshotColumn,
  DesiredSchemaSnapshotTable,
} from './desiredSchemaSnapshotTypes'
import {
  reserveCreatedPrimaryKey,
  reserveDesiredForeignKey,
  reserveDesiredUniqueConstraint,
} from './migrationPlan'

type Namespace = readonly CanonicalNamespaceSegment[]
type Columns = Map<string, DesiredSchemaSnapshotColumn>

type Validation = {
  dialect: Dialect
  identities: CanonicalRelationIdentityModule
  names: PhysicalNameRegistry
}

/** Keep user-controlled content out of validation diagnostics. */
function requireValid(accepted: unknown): asserts accepted {
  if (!accepted)
    throw new SchemaError({ message: 'Invalid desired schema snapshot semantics' })
}

/** Use the selected dialect's identity and physical name scopes for the entire graph. */
function validation(snapshot: DesiredSchemaSnapshot, dialect: Dialect): Validation {
  const { namespaceContext, registrationDefault } = snapshot.profile
  const identities = dialect.identity.create({ context: namespaceContext })

  if (registrationDefault) {
    requireValid(dialect.identity.supportsSnapshotNamespace?.(registrationDefault))
    identities.resolveNamespace(registrationDefault)
    for (const segment of registrationDefault)
      dialect.naming.validate(segment.spelling, 'default namespace')
  }

  return { dialect, identities, names: dialect.naming.createRegistry() }
}

/** Recompute comparison keys from spellings and reject partial or foreign namespaces. */
function checkNamespace(namespace: Namespace, { dialect, identities }: Validation): void {
  const input = namespace.map(({ role, identifier }) => ({
    role,
    spelling: identifier.spelling,
  }))

  requireValid(dialect.identity.supportsSnapshotNamespace?.(input))
  const resolved = identities.resolveNamespace(input)
  for (const [i, { identifier }] of namespace.entries()) {
    dialect.naming.validate(identifier.spelling, 'namespace')
    requireValid(resolved[i].identifier.comparisonKey === identifier.comparisonKey)
  }
}

function checkRelation(identity: CanonicalRelationIdentity, context: Validation): void {
  checkNamespace(identity.namespace, context)
  const { relation } = identity
  context.dialect.naming.validate(relation.spelling, 'relation')
  const resolved = context.identities.resolve({
    relation: relation.spelling,
    namespace: identity.namespace.map(({ role, identifier }) => ({
      role,
      spelling: identifier.spelling,
    })),
  })

  requireValid(context.identities.equals(resolved, identity))
}

/** All keys in unordered sets are unique, leaving no spelling ties to break. */
function compareMember(a: CanonicalIdentifier, b: CanonicalIdentifier): number {
  return a.comparisonKey < b.comparisonKey
    ? -1
    : a.comparisonKey > b.comparisonKey
      ? 1
      : 0
}

function checkKey(key: readonly CanonicalIdentifier[], columns: Columns): void {
  requireValid(key.length > 0)
  const seen = new Set<string>()
  for (const { spelling, comparisonKey } of key) {
    requireValid(columns.get(comparisonKey)?.identifier.spelling === spelling)
    requireValid(!seen.has(comparisonKey))
    seen.add(comparisonKey)
  }
}

/** Check generated and authored index names as well as ordered member definitions. */
function checkIndexes(
  table: DesiredSchemaSnapshotTable,
  columns: Columns,
  context: Validation,
): void {
  const { identities, dialect } = context
  const definitions = new Set<string>()
  for (const index of table.indexes) {
    checkKey(index.columns, columns)
    const name = index.name.spelling
    requireValid(
      identities.member('index', name).comparisonKey === index.name.comparisonKey,
    )

    const members = index.columns.map((column) => column.spelling)
    const definition = JSON.stringify([members, index.unique])
    requireValid(!definitions.has(definition))
    definitions.add(definition)

    context.names.reserve({
      owner: table.identity,
      kind: 'index',
      name,
      token: JSON.stringify([table.identity, definition]),
      description: 'index',
    })

    if (index.origin === 'generated')
      requireValid(
        name ===
          dialect.naming.generate({
            kind: 'index',
            owner: table.identity,
            columns: members,
            unique: index.unique,
          }),
      )
  }
}

function checkStorage(
  column: DesiredSchemaSnapshotColumn,
  singlePrimaryKey: boolean,
  dialect: Dialect,
): void {
  const { dataType, databaseDefault, generation, reference, notNull } = column
  requireValid(dialect.schema.snapshotDataType?.(dataType) === dataType)

  if (generation) {
    requireValid(databaseDefault.kind === 'none')

    requireValid(
      dialect.schema.supportsSnapshotGeneration?.(generation, dataType, singlePrimaryKey),
    )
  }

  if (notNull) requireValid(databaseDefault.kind !== 'null')

  if (reference && notNull) {
    const actions = [reference.onDelete, reference.onUpdate]
    requireValid(!actions.includes('set null'))
    requireValid(!actions.includes('set default') || databaseDefault.kind !== 'none')
  }
}

/** Reserve the same generated constraint names that planning would use on creation. */
function reserveConstraints(
  table: DesiredSchemaSnapshotTable,
  context: Validation,
): void {
  const { dialect, identities, names } = context
  const { identity } = table
  reserveCreatedPrimaryKey(dialect.naming, identity, table, identities, names)

  for (const { identifier, unique, reference } of table.columns) {
    if (unique)
      reserveDesiredUniqueConstraint(
        identity,
        identifier.spelling,
        dialect.naming,
        names,
        identities,
      )

    if (reference)
      reserveDesiredForeignKey(
        identity,
        identifier.spelling,
        reference,
        dialect.naming,
        names,
        identities,
      )
  }
}

/** Validate each table first, so a second pass can follow cyclic foreign keys. */
function checkTable(table: DesiredSchemaSnapshotTable, context: Validation): Columns {
  const { dialect, identities, names } = context
  const { identity, primaryKey } = table
  names.reserve({
    owner: identity,
    kind: 'relation',
    name: identity.relation.spelling,
    token: 'relation',
    description: 'table',
  })

  const properties = new Set<string>()
  const columns: Columns = new Map()
  for (const column of table.columns) {
    const { property, identifier } = column
    identities.member('column', property)
    requireValid(!properties.has(property) && !columns.has(identifier.comparisonKey))
    properties.add(property)
    columns.set(identifier.comparisonKey, column)
    dialect.naming.validate(identifier.spelling, 'column')

    requireValid(
      identities.member('column', identifier.spelling).comparisonKey ===
        identifier.comparisonKey,
    )

    const single =
      primaryKey.length === 1 && primaryKey[0].comparisonKey === identifier.comparisonKey

    checkStorage(column, single, dialect)

    if (single) requireValid(!column.unique)
  }

  checkKey(primaryKey, columns)
  requireValid(primaryKey.every((key) => columns.get(key.comparisonKey)?.notNull))

  reserveConstraints(table, context)

  checkIndexes(table, columns, context)
  return columns
}

function checkReference(
  column: DesiredSchemaSnapshotColumn,
  target: { table: DesiredSchemaSnapshotTable; columns: Columns } | undefined,
  context: Validation,
): void {
  const reference = column.reference
  requireValid(target && reference)
  checkRelation(reference.relation, context)
  const key = reference.column.comparisonKey
  const member = target.columns.get(key)
  requireValid(member && member.identifier.spelling === reference.column.spelling)
  const { primaryKey, indexes } = target.table
  requireValid(
    member.unique ||
      (primaryKey.length === 1 && primaryKey[0].comparisonKey === key) ||
      indexes.some(
        (index) =>
          index.unique &&
          index.columns.length === 1 &&
          index.columns[0].comparisonKey === key,
      ),
  )

  const { schema } = context.dialect
  requireValid(
    schema.normalizeDataType(member.dataType) ===
      schema.normalizeDataType(column.dataType),
  )
}

function canonicalOwnership(
  snapshot: DesiredSchemaSnapshot,
  context: Validation,
): DesiredSchemaSnapshot['ownership'] {
  const { identities } = context
  const absentRelations = [...snapshot.ownership.absentRelations].sort((a, b) =>
    identities.compare(a, b),
  )

  const seen = identities.createRegistry<true>()
  for (const table of snapshot.tables) seen.set(table.identity, true)

  for (const identity of absentRelations) {
    checkRelation(identity, context)
    requireValid(!seen.has(identity))
    seen.set(identity, true)
  }

  const namespaceIdentity = (namespace: Namespace) => ({
    namespace,
    relation: { spelling: '', comparisonKey: '' },
  })

  const completeNamespaces = [...snapshot.ownership.completeNamespaces]
  for (const namespace of completeNamespaces) {
    checkNamespace(namespace, context)
    const identity = namespaceIdentity(namespace)
    requireValid(!seen.has(identity))
    seen.set(identity, true)
  }

  completeNamespaces.sort((a, b) =>
    identities.compare(namespaceIdentity(a), namespaceIdentity(b)),
  )

  return { completeNamespaces, absentRelations }
}

/** Canonicalize sets only. Key and index member order is significant. */
export function canonicalSnapshot(
  snapshot: DesiredSchemaSnapshot,
  dialect: Dialect,
): DesiredSchemaSnapshot {
  const context = validation(snapshot, dialect)
  const { identities } = context
  const registry = identities.createRegistry<{
    table: DesiredSchemaSnapshotTable
    columns: Columns
  }>()

  const tables = snapshot.tables
    .map((table) => {
      checkRelation(table.identity, context)
      requireValid(!registry.has(table.identity))
      registry.set(table.identity, { table, columns: checkTable(table, context) })
      return {
        ...table,
        columns: [...table.columns].sort((a, b) =>
          compareMember(a.identifier, b.identifier),
        ),
        indexes: [...table.indexes].sort((a, b) => compareMember(a.name, b.name)),
      }
    })
    .sort((a, b) => identities.compare(a.identity, b.identity))

  for (const column of tables.flatMap((table) => table.columns)) {
    if (column.reference)
      checkReference(column, registry.get(column.reference.relation), context)
  }

  return { ...snapshot, ownership: canonicalOwnership(snapshot, context), tables }
}
