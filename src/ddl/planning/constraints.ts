import type { LoweredDesiredColumn, LoweredDesiredTable } from '@/dialects'
import type {
  CanonicalIdentifier,
  CanonicalRelationIdentity,
  CanonicalRelationIdentityModule,
  MigrationRelationShape,
} from '@/migrations'

import type {
  PlanningCatalogColumn as CatalogColumn,
  PlanningCatalogForeignKey as CatalogForeignKey,
  PlanningCatalogKeyConstraint as CatalogKeyConstraint,
  PlanningCatalogTable as CatalogTable,
} from '../planningCatalog'

import {
  arraysEqual,
  compareCodeUnits,
  compareStringArrays,
  hasSupportedCatalogSemantics,
  memberKeys,
  normalizeAction,
} from './members'
import type { ConstraintReservations } from './reservations'
import type { MigrationColumnReference, MigrationStep, PlanningIssue } from './types'

type CanonicalForeignKey = {
  columns: readonly string[]
  referencedRelation: CanonicalRelationIdentity
  referencedColumns: readonly string[]
  onDelete: string
  onUpdate: string
}

/**
 * Compares every semantic field of two normalized foreign-key definitions.
 *
 * @param left - First normalized foreign key.
 * @param right - Second normalized foreign key.
 * @param identities - Identity module used to compare referenced relations.
 */
function compareForeignKeys(
  left: CanonicalForeignKey,
  right: CanonicalForeignKey,
  identities: CanonicalRelationIdentityModule,
): number {
  return (
    compareStringArrays(left.columns, right.columns) ||
    identities.compare(left.referencedRelation, right.referencedRelation) ||
    compareStringArrays(left.referencedColumns, right.referencedColumns) ||
    compareCodeUnits(left.onDelete, right.onDelete) ||
    compareCodeUnits(left.onUpdate, right.onUpdate)
  )
}

/**
 * Normalizes an introspected foreign key for semantic comparison.
 *
 * @param foreignKey - Introspected foreign key to normalize.
 */
function canonicalCatalogForeignKey(
  foreignKey: CatalogForeignKey,
  identities: CanonicalRelationIdentityModule,
): CanonicalForeignKey {
  return {
    columns: memberKeys('column', foreignKey.columns, identities),
    referencedRelation: foreignKey.referencedRelation,
    referencedColumns: memberKeys('column', foreignKey.referencedColumns, identities),
    onDelete: normalizeAction(foreignKey.onDelete),
    onUpdate: normalizeAction(foreignKey.onUpdate),
  }
}

/**
 * Normalizes a desired column reference for semantic comparison.
 *
 * @param column - Desired column containing a foreign-key reference.
 *
 * @returns Desired foreign-key semantics with canonical target and member identifiers.
 */
function canonicalDesiredForeignKey(column: LoweredDesiredColumn): CanonicalForeignKey {
  const reference = column.reference!
  return {
    columns: [column.identifier.comparisonKey],
    referencedRelation: reference.relation,
    referencedColumns: [reference.column.comparisonKey],
    onDelete: normalizeAction(reference.onDelete),
    onUpdate: normalizeAction(reference.onUpdate),
  }
}

/**
 * Finds unique constraints that cover exactly one requested column.
 *
 * @param constraints - Introspected unique constraints to search.
 * @param column - Desired unique column name.
 */
function matchUniqueConstraints(
  constraints: readonly CatalogKeyConstraint[],
  column: CanonicalIdentifier,
  identities: CanonicalRelationIdentityModule,
): CatalogKeyConstraint[] {
  return constraints.filter((constraint) =>
    arraysEqual(memberKeys('column', constraint.columns, identities), [
      column.comparisonKey,
    ]),
  )
}

/**
 * Finds introspected foreign keys semantically equal to an expected key.
 *
 * @param foreignKeys - Introspected foreign keys to search.
 * @param expected - Normalized desired foreign key.
 * @param identities - Identity module used for relation comparison.
 */
function matchForeignKeys(
  foreignKeys: readonly CatalogForeignKey[],
  expected: CanonicalForeignKey,
  identities: CanonicalRelationIdentityModule,
): CatalogForeignKey[] {
  return foreignKeys.filter(
    (foreignKey) =>
      compareForeignKeys(
        canonicalCatalogForeignKey(foreignKey, identities),
        expected,
        identities,
      ) === 0,
  )
}

type DesiredUniqueConstraintMatching = {
  expected: LoweredDesiredColumn[]
  live: CatalogTable
  identities: CanonicalRelationIdentityModule
  issues: PlanningIssue[]
  identity: CanonicalRelationIdentity
  matched: Set<CatalogKeyConstraint>
}

type ManagedConstraintIssueCollection = Readonly<{
  live: CatalogTable
  desired: LoweredDesiredTable
  shape: MigrationRelationShape
  issues: PlanningIssue[]
  identities: CanonicalRelationIdentityModule
  liveColumns: ReadonlyMap<string, CatalogColumn>
}>

/**
 * Matches desired unique keys and records unsupported changes to existing keys.
 *
 * @param input - Desired unique constraint matching inputs and shared accumulators.
 */
function matchDesiredUniqueConstraints(input: DesiredUniqueConstraintMatching) {
  const { expected, live, identities, issues, identity, matched } = input

  for (const column of expected) {
    const matches = matchUniqueConstraints(
      live.uniqueConstraints,
      column.identifier,
      identities,
    )

    if (matches.length > 1) {
      issues.push({
        identity,
        target: column.identifier.comparisonKey,
        property: 'ambiguous_semantic_match',
        message: `Ambiguous unique constraint semantic match for ${identities.format(
          identity,
          { role: 'column', spelling: column.identifier.spelling },
        )}`,
      })
    }

    for (const match of matches) matched.add(match)
    const match = matches.at(0)

    if (!match) continue

    if (!hasSupportedCatalogSemantics(match)) {
      issues.push({
        identity,
        target: column.identifier.comparisonKey,
        property: 'unsupported_catalog_semantics',
        message: `Unsupported unique constraint catalog semantics for ${identities.format(
          identity,
          { role: 'column', spelling: column.identifier.spelling },
        )}`,
      })
    }
  }
}

/** Tests whether a constraint survives the column drops of a complete desired shape. */
function constraintColumnsRetained(
  constraint: CatalogKeyConstraint,
  desired: LoweredDesiredTable,
  identities: CanonicalRelationIdentityModule,
): boolean {
  return constraint.columns.every((name) =>
    desired.columns.some(
      (column) =>
        column.identifier.comparisonKey ===
        identities.member('column', name).comparisonKey,
    ),
  )
}

/** Collects unsupported unique-constraint drift for one managed relation. */
function collectUniqueConstraintIssues({
  live,
  desired,
  shape,
  issues,
  identities,
  liveColumns,
}: ManagedConstraintIssueCollection): void {
  const identity = live.identity
  const expected = desired.columns.filter(
    (column) => column.unique && liveColumns.has(column.identifier.comparisonKey),
  )

  const matched = new Set<CatalogKeyConstraint>()

  matchDesiredUniqueConstraints({ expected, live, identities, issues, identity, matched })

  if (
    shape === 'complete' &&
    live.uniqueConstraints.some(
      (constraint) =>
        !matched.has(constraint) &&
        constraintColumnsRetained(constraint, desired, identities),
    )
  ) {
    issues.push({
      identity,
      target: '',
      property: 'unique_constraint',
      message: `Unsupported removal of extra unique constraints for '${identities.format(identity)}'`,
    })
  }
}

/**
 * Matches existing foreign keys and records ambiguous or unsupported reference changes.
 *
 * @param expected - Expected profile, evidence, or result used by the current check.
 * @param live - Observed table or index definition to compare with desired metadata.
 * @param identities - Canonical identity operations for the resolved namespace context.
 * @param issues - Mutable validation or capability issues collected before exposing a
 *   plan.
 * @param identity - Canonical relation or physical-session identity used by this
 *   operation.
 * @param tableName - Authored table spelling used in validation diagnostics.
 * @param matched - Observed constraints already matched to desired semantics.
 */
function matchDesiredForeignKeys(
  expected: CanonicalForeignKey[],
  live: CatalogTable,
  identities: CanonicalRelationIdentityModule,
  issues: PlanningIssue[],
  identity: CanonicalRelationIdentity,
  tableName: string,
  matched: Set<CatalogForeignKey>,
) {
  for (const expectedForeignKey of expected) {
    const matches = matchForeignKeys(live.foreignKeys, expectedForeignKey, identities)

    if (matches.length > 1) {
      issues.push({
        identity,
        target: expectedForeignKey.columns.join('\0'),
        property: 'ambiguous_semantic_match',
        message: `Ambiguous foreign key semantic match for '${tableName}'`,
      })
    }

    for (const match of matches) matched.add(match)
    const match = matches.at(0)

    if (!match) continue

    if (!hasSupportedCatalogSemantics(match)) {
      issues.push({
        identity,
        target: expectedForeignKey.columns.join('\0'),
        property: 'unsupported_catalog_semantics',
        message: `Unsupported foreign key catalog semantics for '${tableName}'`,
      })
    }
  }
}

/** Collects unsupported foreign-key drift for one managed relation. */
function collectForeignKeyIssues({
  live,
  desired,
  shape,
  issues,
  identities,
  liveColumns,
}: ManagedConstraintIssueCollection): void {
  const identity = live.identity
  const tableName = identities.format(identity)

  const expected = desired.columns
    .filter(
      (column) =>
        column.reference !== undefined &&
        liveColumns.has(column.identifier.comparisonKey),
    )
    .map((column) => canonicalDesiredForeignKey(column))
    .sort((left, right) => compareForeignKeys(left, right, identities))

  const matched = new Set<CatalogForeignKey>()

  matchDesiredForeignKeys(
    expected,
    live,
    identities,
    issues,
    identity,
    tableName,
    matched,
  )

  if (
    shape === 'complete' &&
    live.foreignKeys.some(
      (foreignKey) =>
        !matched.has(foreignKey) &&
        constraintColumnsRetained(foreignKey, desired, identities),
    )
  ) {
    issues.push({
      identity,
      target: '',
      property: 'foreign_key',
      message: `Unsupported removal of extra foreign keys for '${tableName}'`,
    })
  }
}

/**
 * Reports unsupported changes to an observed primary key.
 *
 * @param live - Observed table or index definition to compare with desired metadata.
 * @param identities - Canonical identity operations for the resolved namespace context.
 * @param desired - Lowered desired table or schema metadata used for comparison.
 * @param issues - Mutable validation or capability issues collected before exposing a
 *   plan.
 * @param identity - Canonical relation or physical-session identity used by this
 *   operation.
 * @param tableName - Authored table spelling used in validation diagnostics.
 */
function collectPrimaryKeyIssues(
  live: CatalogTable,
  identities: CanonicalRelationIdentityModule,
  desired: LoweredDesiredTable,
  issues: PlanningIssue[],
  identity: CanonicalRelationIdentity,
  tableName: string,
) {
  if (live.primaryKey !== null) {
    const current = live.primaryKey.columns

    if (
      !hasSupportedCatalogSemantics(live.primaryKey) ||
      !arraysEqual(
        memberKeys('column', current, identities),
        desired.primaryKey.map((column) => column.comparisonKey),
      )
    ) {
      issues.push({
        identity,
        target: '',
        property: 'primary_key',
        message: `Unsupported primary key change for '${tableName}'`,
      })
    }
  }
}

/** Check primary, unique and foreign keys against the original managed columns. */
function collectConstraintIssues(input: ManagedConstraintIssueCollection): void {
  const { live, identities, desired, issues } = input
  collectPrimaryKeyIssues(
    live,
    identities,
    desired,
    issues,
    live.identity,
    identities.format(live.identity),
  )

  collectUniqueConstraintIssues(input)
  collectForeignKeyIssues(input)
}

/**
 * Resolves a desired foreign-key reference into its structured plan payload.
 *
 * @param reference - Desired foreign-key reference to resolve.
 */
function structuredReference(
  reference: NonNullable<LoweredDesiredColumn['reference']>,
): MigrationColumnReference {
  return {
    relation: reference.relation,
    column: reference.column,
    ...(reference.onDelete === undefined ? {} : { onDelete: reference.onDelete }),
    ...(reference.onUpdate === undefined ? {} : { onUpdate: reference.onUpdate }),
  }
}

type ColumnConstraintReconciliation = ConstraintReservations &
  Readonly<{
    live: CatalogTable
    desired: LoweredDesiredTable
    identity: CanonicalRelationIdentity
    steps: MigrationStep[]
    deferredForeignKeys: Extract<MigrationStep, { kind: 'add_foreign_key' }>[]
    identities: CanonicalRelationIdentityModule
    liveColumns: ReadonlyMap<string, CatalogColumn>
  }>

/** Reserve unique keys for columns already present in the catalog. */
function appendMissingUniqueConstraints(input: ColumnConstraintReconciliation) {
  const {
    desired,
    liveColumns,
    live,
    identities,
    reserveUniqueConstraint,
    identity,
    steps,
  } = input

  const uniqueColumns = desired.columns

  for (const desiredColumn of uniqueColumns) {
    if (!desiredColumn.unique || !liveColumns.has(desiredColumn.identifier.comparisonKey))
      continue

    const matches = matchUniqueConstraints(
      live.uniqueConstraints,
      desiredColumn.identifier,
      identities,
    )

    if (matches.length !== 0) continue

    reserveUniqueConstraint(identity, desiredColumn.identifier.spelling)

    steps.push({
      kind: 'add_unique_constraint',
      target: {
        kind: 'column',
        relation: identity,
        column: desiredColumn.identifier,
      },
    })
  }
}

/**
 * Adds desired foreign keys that have no equivalent observed constraint.
 *
 * @param input - Column constraint reconciliation inputs and shared accumulators.
 */
function appendMissingForeignKeys(input: ColumnConstraintReconciliation) {
  const {
    live,
    desired,
    identity,
    deferredForeignKeys,
    identities,
    reserveForeignKey,
    liveColumns,
  } = input

  const foreignKeyColumns = desired.columns
  for (const desiredColumn of foreignKeyColumns) {
    if (
      !desiredColumn.reference ||
      !liveColumns.has(desiredColumn.identifier.comparisonKey)
    )
      continue

    const expected = canonicalDesiredForeignKey(desiredColumn)
    const matches = matchForeignKeys(live.foreignKeys, expected, identities)

    if (matches.length !== 0) continue

    reserveForeignKey(
      identity,
      desiredColumn.identifier.spelling,
      desiredColumn.reference,
    )

    deferredForeignKeys.push({
      kind: 'add_foreign_key',
      target: {
        kind: 'column',
        relation: identity,
        column: desiredColumn.identifier,
      },
      references: structuredReference(desiredColumn.reference),
    })
  }
}

/** Adds desired unique and foreign-key constraints missing from an existing relation. */
function appendMissingColumnConstraints(input: ColumnConstraintReconciliation): void {
  appendMissingUniqueConstraints(input)
  appendMissingForeignKeys(input)
}

export { collectConstraintIssues, structuredReference, appendMissingColumnConstraints }
