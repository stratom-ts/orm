import type { DialectNaming, LoweredDesiredColumn, LoweredDesiredTable } from '@/dialects'
import type {
  CanonicalRelationIdentity,
  CanonicalRelationIdentityModule,
  PhysicalNameRegistry,
} from '@/migrations'
import { MigrationError } from '@/utils'

import type {
  PlanningCatalogTable as CatalogTable,
  PlanningCatalog,
} from '../planningCatalog'

import { reserveCatalogIndexes } from './indexes'
import { namespaceNameKey, normalizeAction } from './members'

/**
 * Reserves the generated primary-key name before creating a relation.
 *
 * @param naming - Physical-name generation, validation, and uniqueness rules.
 * @param identity - Canonical relation or physical-session identity used by this
 *   operation.
 * @param desired - Lowered desired table or schema metadata used for comparison.
 * @param identities - Canonical identity operations for the resolved namespace context.
 * @param physicalNames - Registry that detects physical-name collisions in the selected
 *   dialect scopes.
 */
function reserveCreatedPrimaryKey(
  naming: DialectNaming,
  identity: CanonicalRelationIdentity,
  desired: Pick<LoweredDesiredTable, 'primaryKey'>,
  identities: CanonicalRelationIdentityModule,
  physicalNames: PhysicalNameRegistry,
): void {
  const primaryKeyName = naming.generate({
    kind: 'primaryKey',
    owner: identity,
    columns: desired.primaryKey.map((column) => column.spelling),
  })

  const primaryKeyToken = `generated-primary-key:${identities.format(identity)}:${JSON.stringify(desired.primaryKey.map((column) => column.comparisonKey))}`
  const primaryKeyDescription = `generated primary key on ${identities.format(identity)}`
  physicalNames.reserve({
    kind: 'primaryKey',
    owner: identity,
    name: primaryKeyName,
    token: primaryKeyToken,
    description: primaryKeyDescription,
  })

  physicalNames.reserve({
    kind: 'check',
    owner: identity,
    name: primaryKeyName,
    token: primaryKeyToken,
    description: primaryKeyDescription,
  })
}

/**
 * Reserves catalog names that are not already represented by decoded relations or
 * indexes.
 *
 * @param planningCatalog - Validated catalog fields used by Migration Plan construction.
 * @param representedCatalogNames - Observed names already represented by decoded catalog
 *   objects.
 * @param identities - Canonical identity operations for the resolved namespace context.
 * @param physicalNames - Registry that detects physical-name collisions in the selected
 *   dialect scopes.
 */
function reservePhysicalCatalogNames(
  planningCatalog: PlanningCatalog,
  representedCatalogNames: Set<string>,
  identities: CanonicalRelationIdentityModule,
  physicalNames: PhysicalNameRegistry,
) {
  for (const reservation of planningCatalog.nameReservations) {
    if (
      representedCatalogNames.has(
        namespaceNameKey(reservation.namespace, reservation.name),
      )
    ) {
      continue
    }

    if (reservation.namespace.length === 0) {
      throw new MigrationError({
        message: `Catalog name reservation ${JSON.stringify(reservation.name)} is missing its namespace`,
      })
    }

    // A reserved name occupies its namespace's relation scope, whatever object it is.
    const owner = identities.resolve({
      namespace: reservation.namespace.map(({ role, identifier }) => ({
        role,
        spelling: identifier.spelling,
      })),
      relation: reservation.name,
    })

    physicalNames.reserve({
      kind: 'relation',
      owner,
      name: reservation.name,
      token: `catalog:${namespaceNameKey(reservation.namespace, reservation.name)}`,
      description: `catalog object ${JSON.stringify(reservation.name)}`,
    })
  }
}

/**
 * Constraint names may occupy both the relation's constraint scope and a backing index's
 * namespace.
 */
function reserveCatalogKeys(
  table: CatalogTable,
  identities: CanonicalRelationIdentityModule,
  physicalNames: PhysicalNameRegistry,
  representedCatalogNames: Set<string>,
) {
  const identity = table.identity
  const { namespace } = identity

  function reserveKey(kind: 'unique' | 'primaryKey', name: string) {
    const key = namespaceNameKey(namespace, name)
    const description = `catalog ${kind === 'unique' ? 'unique constraint' : 'primary key'} ${JSON.stringify(name)}`
    physicalNames.reserve({
      kind,
      owner: identity,
      name,
      token: `catalog:${key}`,
      description,
    })

    physicalNames.reserve({
      kind: 'check',
      owner: identity,
      name,
      token: `catalog-constraint:${identities.format(identity)}:${name}`,
      description,
    })

    representedCatalogNames.add(key)
  }

  if (table.primaryKey?.name !== undefined)
    reserveKey('primaryKey', table.primaryKey.name)

  for (const constraint of table.uniqueConstraints) {
    if (constraint.name !== undefined) reserveKey('unique', constraint.name)
  }

  for (const constraint of table.foreignKeys) {
    if (constraint.name === undefined) continue

    physicalNames.reserve({
      kind: 'foreignKey',
      owner: identity,
      name: constraint.name,
      token: `catalog-constraint:${identities.format(identity)}:${constraint.name}`,
      description: `catalog foreign key ${JSON.stringify(constraint.name)}`,
    })
  }
}

/**
 * Reserves observed relation, index and constraint names in canonical relation order.
 * Tracking represented names prevents a second reservation for the same catalog object.
 */
function reservePlanningCatalogNames(
  planningCatalog: PlanningCatalog,
  sortedCatalogTables: readonly CatalogTable[],
  identities: CanonicalRelationIdentityModule,
  physicalNames: PhysicalNameRegistry,
  identitiesFor: (identity: CanonicalRelationIdentity) => CanonicalRelationIdentityModule,
): void {
  const representedCatalogNames = new Set<string>()

  for (const table of sortedCatalogTables) {
    const identity = table.identity
    const scoped = identitiesFor(identity)
    physicalNames.reserve({
      kind: 'relation',
      owner: identity,
      name: identity.relation.spelling,
      token: `relation:${scoped.format(identity)}`,
      description: `catalog relation ${scoped.format(identity)}`,
    })

    representedCatalogNames.add(
      namespaceNameKey(identity.namespace, identity.relation.spelling),
    )

    reserveCatalogIndexes(
      table.indexes,
      identity,
      scoped,
      physicalNames,
      representedCatalogNames,
    )

    reserveCatalogKeys(table, scoped, physicalNames, representedCatalogNames)
  }

  reservePhysicalCatalogNames(
    planningCatalog,
    representedCatalogNames,
    identities,
    physicalNames,
  )

  for (const reservation of planningCatalog.constraintNameReservations) {
    const owner = reservation.relation
    physicalNames.reserve({
      kind: 'check',
      owner,
      name: reservation.name,
      token: `catalog-constraint:${identities.format(owner)}:${reservation.name}`,
      description: `catalog constraint ${JSON.stringify(reservation.name)}`,
    })
  }
}

/**
 * Reserves the deterministic names used by a desired unique constraint.
 *
 * @param owner - Canonical identity of the constrained table.
 * @param column - Unique column name.
 */
function reserveDesiredUniqueConstraint(
  owner: CanonicalRelationIdentity,
  column: string,
  naming: DialectNaming,
  physicalNames: PhysicalNameRegistry,
  identities: CanonicalRelationIdentityModule,
): void {
  const name = naming.generate({ kind: 'unique', owner, columns: [column] })
  const token = `generated-unique:${identities.format(owner)}:${column}`
  const description = `generated unique constraint on ${identities.format(owner, {
    role: 'column',
    spelling: column,
  })}`

  physicalNames.reserve({
    kind: 'unique',
    owner,
    name,
    token,
    description,
  })

  physicalNames.reserve({
    kind: 'check',
    owner,
    name,
    token,
    description,
  })
}

/**
 * Reserves the deterministic physical name for a desired foreign key.
 *
 * @param owner - Canonical identity of the referencing table.
 * @param column - Referencing column name.
 * @param reference - Desired foreign-key target and actions.
 */
function reserveDesiredForeignKey(
  owner: CanonicalRelationIdentity,
  column: string,
  reference: NonNullable<LoweredDesiredColumn['reference']>,
  naming: DialectNaming,
  physicalNames: PhysicalNameRegistry,
  identities: CanonicalRelationIdentityModule,
): void {
  const referenced = reference.relation
  const name = naming.generate({
    kind: 'foreignKey',
    owner,
    columns: [column],
    referencedRelation: referenced,
    referencedColumns: [reference.column.spelling],
    onDelete: normalizeAction(reference.onDelete),
    onUpdate: normalizeAction(reference.onUpdate),
  })

  physicalNames.reserve({
    kind: 'foreignKey',
    owner,
    name,
    token: `generated-foreign-key:${identities.format(owner)}:${column}:${identities.format(referenced)}:${reference.column.comparisonKey}:${normalizeAction(reference.onDelete)}:${normalizeAction(reference.onUpdate)}`,
    description: `generated foreign key on ${identities.format(owner, {
      role: 'column',
      spelling: column,
    })}`,
  })
}

type ConstraintReservations = {
  reserveForeignKey: (
    owner: CanonicalRelationIdentity,
    column: string,
    reference: NonNullable<LoweredDesiredColumn['reference']>,
  ) => void
  reserveUniqueConstraint: (owner: CanonicalRelationIdentity, column: string) => void
}

/**
 * Binds desired unique and foreign-key name reservations to the planning registries.
 *
 * @param naming - Physical-name generation, validation, and uniqueness rules.
 * @param physicalNames - Registry that detects physical-name collisions in the selected
 *   dialect scopes.
 * @param identities - Canonical identity operations for the resolved namespace context.
 *
 * @returns Foreign-key and unique-key reservation callbacks bound to the planning
 *   registries.
 */
function createDesiredNameReservations(
  naming: DialectNaming,
  physicalNames: PhysicalNameRegistry,
  identities: CanonicalRelationIdentityModule,
): ConstraintReservations {
  return {
    reserveForeignKey: (owner, column, reference) =>
      reserveDesiredForeignKey(
        owner,
        column,
        reference,
        naming,
        physicalNames,
        identities,
      ),
    reserveUniqueConstraint: (owner, column) =>
      reserveDesiredUniqueConstraint(owner, column, naming, physicalNames, identities),
  }
}

export type { ConstraintReservations }

export {
  reserveCreatedPrimaryKey,
  reservePlanningCatalogNames,
  reserveDesiredUniqueConstraint,
  reserveDesiredForeignKey,
  createDesiredNameReservations,
}
