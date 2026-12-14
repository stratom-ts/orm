import type {
  CanonicalIdentifier,
  CanonicalRelationIdentityModule,
} from '@/migrations/canonicalRelationIdentity'

import type { DesiredSchemaDifference } from './declaredChangesTypes'
import type {
  DesiredSchemaSnapshotColumn as Column,
  DesiredSchemaSnapshotDefault,
  DesiredSchemaSnapshotIndex as Index,
  DesiredSchemaSnapshotTable as Table,
} from './desiredSchemaSnapshotTypes'
import type { MigrationColumnTarget } from './migrationPlan'

/** Keys and indexes preserve member order, including after a physical rename. */
function sameMembers(
  before: readonly CanonicalIdentifier[],
  after: readonly CanonicalIdentifier[],
): boolean {
  return (
    before.length === after.length &&
    before.every((column, i) => column.comparisonKey === after[i].comparisonKey)
  )
}

function sameReference(
  before: Column['reference'],
  after: Column['reference'],
  identities: CanonicalRelationIdentityModule,
): boolean {
  if (!before || !after) return before === after

  return (
    identities.equals(before.relation, after.relation) &&
    before.column.comparisonKey === after.column.comparisonKey &&
    before.onDelete === after.onDelete &&
    before.onUpdate === after.onUpdate
  )
}

/** Redactions contribute incomplete evidence separately from known differences. */
function knownDefaultChange(
  before: DesiredSchemaSnapshotDefault,
  after: DesiredSchemaSnapshotDefault,
): boolean {
  // Presence is still known when the value itself is unavailable.
  if (before.kind === 'redacted' || after.kind === 'redacted')
    return before.kind === 'none' || after.kind === 'none'

  return (
    before.kind !== after.kind ||
    (before.kind === 'portableExpression' &&
      after.kind === 'portableExpression' &&
      before.expression !== after.expression)
  )
}

function compareColumn(
  before: Column,
  after: Column,
  target: MigrationColumnTarget,
  identities: CanonicalRelationIdentityModule,
): DesiredSchemaDifference[] {
  const differences: DesiredSchemaDifference[] = []

  function change<P extends keyof Column>(property: P) {
    return {
      kind: 'changed' as const,
      target,
      property,
      before: before[property],
      after: after[property],
    }
  }

  // Snapshot types already normalize aliases and preserve SQLite's exact INTEGER.
  if (before.dataType !== after.dataType) differences.push(change('dataType'))

  if (before.notNull !== after.notNull) differences.push(change('notNull'))

  if (before.unique !== after.unique) differences.push(change('unique'))

  if (before.generation !== after.generation) differences.push(change('generation'))

  if (knownDefaultChange(before.databaseDefault, after.databaseDefault))
    differences.push(change('databaseDefault'))

  if (!sameReference(before.reference, after.reference, identities))
    differences.push(change('reference'))

  return differences
}

function compareColumns(
  previous: Table,
  current: Table,
  identities: CanonicalRelationIdentityModule,
): DesiredSchemaDifference[] {
  const differences: DesiredSchemaDifference[] = []
  const remaining = new Map(
    previous.columns.map((column) => [column.identifier.comparisonKey, column]),
  )

  for (const after of current.columns) {
    const target = {
      kind: 'column' as const,
      relation: current.identity,
      column: after.identifier,
    }

    const before = remaining.get(after.identifier.comparisonKey)

    if (!before) {
      differences.push({ target, kind: 'added', property: 'column', before: null, after })
      continue
    }

    remaining.delete(after.identifier.comparisonKey)
    differences.push(...compareColumn(before, after, target, identities))
  }

  for (const before of remaining.values()) {
    const target = {
      kind: 'column' as const,
      relation: previous.identity,
      column: before.identifier,
    }

    differences.push({ target, kind: 'removed', property: 'column', before, after: null })
  }

  return differences
}

/** Snapshot validation guarantees one index per ordered definition on each table. */
function indexDefinition(index: Index): string {
  return JSON.stringify([
    index.unique,
    index.columns.map((column) => column.comparisonKey),
  ])
}

/** Reserve semantic matches before a name fallback can claim a generated index. */
function matchIndexes(previous: Table, current: Table): Map<Index, Index> {
  const remaining = new Map(
    previous.indexes.map((index) => [index.name.comparisonKey, index]),
  )

  const byDefinition = new Map(
    previous.indexes.map((index) => [indexDefinition(index), index]),
  )

  const matches = new Map<Index, Index>()

  function claim(after: Index, before: Index | undefined): void {
    if (before && remaining.delete(before.name.comparisonKey)) matches.set(after, before)
  }

  for (const after of current.indexes) {
    const before = remaining.get(after.name.comparisonKey)

    if (after.origin === 'explicit' && before?.origin === 'explicit') claim(after, before)
  }

  for (const after of current.indexes) {
    if (after.origin === 'generated')
      claim(after, byDefinition.get(indexDefinition(after)))
  }

  for (const after of current.indexes) {
    if (!matches.has(after)) claim(after, remaining.get(after.name.comparisonKey))
  }

  return matches
}

function compareIndexes(previous: Table, current: Table): DesiredSchemaDifference[] {
  const differences: DesiredSchemaDifference[] = []
  const matches = matchIndexes(previous, current)
  const claimed = new Set(matches.values())

  for (const after of current.indexes) {
    const target = {
      kind: 'index' as const,
      relation: current.identity,
      index: after.name,
    }

    const before = matches.get(after)

    if (!before) {
      differences.push({ target, kind: 'added', property: 'index', before: null, after })
      continue
    }

    if (
      before.origin !== after.origin ||
      before.unique !== after.unique ||
      !sameMembers(before.columns, after.columns)
    )
      differences.push({ target, kind: 'changed', property: 'index', before, after })
  }

  for (const before of previous.indexes) {
    if (claimed.has(before)) continue

    const target = {
      kind: 'index' as const,
      relation: previous.identity,
      index: before.name,
    }

    differences.push({ target, kind: 'removed', property: 'index', before, after: null })
  }

  return differences
}

/** Compare two validated declarations after projecting explicit column renames. */
function compareDeclaredMembers(
  previous: Table,
  current: Table,
  identities: CanonicalRelationIdentityModule,
): DesiredSchemaDifference[] {
  const differences = compareColumns(previous, current, identities)

  if (!sameMembers(previous.primaryKey, current.primaryKey))
    differences.push({
      target: { kind: 'relation', relation: current.identity },
      property: 'primaryKey',
      kind: 'changed',
      before: previous.primaryKey,
      after: current.primaryKey,
    })

  return [...differences, ...compareIndexes(previous, current)]
}

export { compareDeclaredMembers, knownDefaultChange }
