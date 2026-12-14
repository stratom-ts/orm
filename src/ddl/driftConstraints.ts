import type {
  CatalogForeignKey,
  CatalogIndex,
  CatalogKeyConstraint,
  CatalogSet,
  CatalogTable,
} from '@/dialects/catalog'
import type { CanonicalRelationIdentityModule } from '@/migrations/canonicalRelationIdentity'

import type {
  DesiredSchemaSnapshotColumn,
  DesiredSchemaSnapshotIndex,
  DesiredSchemaSnapshotTable,
} from './desiredSchemaSnapshotTypes'
import type {
  MigrationIndexTarget,
  MigrationRelationTarget,
  MigrationTarget,
} from './migrationPlan'
import { arraysEqual, memberKeys, normalizeAction } from './migrationPlan'
import type { DriftFindings } from './schemaDriftTypes'

type Key = CatalogKeyConstraint | CatalogForeignKey

type Context = {
  desired: DesiredSchemaSnapshotTable
  identities: CanonicalRelationIdentityModule
  findings: DriftFindings
  relation: MigrationRelationTarget
}

/** A supported definition and its current validity are independent evidence. */
function checkEvidence(
  findings: DriftFindings,
  target: MigrationTarget,
  property: 'primaryKey' | 'unique' | 'reference' | 'index',
  { semantics, validity, name }: CatalogKeyConstraint | CatalogIndex,
): boolean {
  if (name.state !== 'present' && name.state !== 'absent')
    findings.issue(target, property, 'incompleteEvidence')

  if (semantics.state !== 'present') {
    findings.issue(
      target,
      property,
      semantics.state === 'unsupported' ? 'unsupportedSemantics' : 'incompleteEvidence',
    )

    return false
  }

  if (validity.state !== 'present' || validity.value === 'building')
    findings.issue(target, property, 'incompleteEvidence')
  else if (validity.value === 'invalid') findings.difference(target, property, 'invalid')

  return true
}

function comparePrimaryKey(context: Context, primary: CatalogTable['primaryKey']) {
  const { desired, identities, relation, findings } = context

  if (primary.state === 'absent') {
    findings.difference(relation, 'primaryKey', 'missing')
    return
  }

  if (primary.state !== 'present') {
    findings.issue(relation, 'primaryKey', 'incompleteEvidence')
    return
  }

  if (!checkEvidence(findings, relation, 'primaryKey', primary.value)) return

  const observed = memberKeys('column', primary.value.columns, identities)
  const expected = desired.primaryKey.map((column) => column.comparisonKey)

  if (!arraysEqual(observed, expected))
    findings.difference(relation, 'primaryKey', 'changed')
}

/** The local member has already matched. Compare the complete reference and actions. */
function sameReference(
  key: Key,
  expected: DesiredSchemaSnapshotColumn['reference'],
  identities: CanonicalRelationIdentityModule,
) {
  return (
    'referencedRelation' in key &&
    expected !== null &&
    identities.equals(key.referencedRelation, expected.relation) &&
    arraysEqual(memberKeys('column', key.referencedColumns, identities), [
      expected.column.comparisonKey,
    ]) &&
    normalizeAction(key.onDelete) === expected.onDelete &&
    normalizeAction(key.onUpdate) === expected.onUpdate
  )
}

/** Only a single differing key on a completely owned member identifies a change. */
function compareColumnKeys(
  context: Context,
  property: 'unique' | 'reference',
  keys: CatalogSet<Key>,
) {
  const { desired, identities, relation, findings } = context

  if (keys.coverage.state !== 'complete') {
    findings.issue(relation, property, 'incompleteEvidence')
    return
  }

  const matched = new Set<Key>()
  for (const column of desired.columns) {
    if (!column[property]) continue

    const target = {
      kind: 'column' as const,
      relation: desired.identity,
      column: column.identifier,
    }

    const local = keys.items.filter((key) =>
      arraysEqual(memberKeys('column', key.columns, identities), [
        column.identifier.comparisonKey,
      ]),
    )

    const exact =
      property === 'unique'
        ? local
        : local.filter((key) => sameReference(key, column.reference, identities))

    const candidates = exact.length || desired.shape === 'additive' ? exact : local
    for (const candidate of candidates) matched.add(candidate)

    if (candidates.length > 1) findings.issue(target, property, 'ambiguousMatch')
    else if (!candidates.length) findings.difference(target, property, 'missing')
    else if (checkEvidence(findings, target, property, candidates[0]) && !exact.length)
      findings.difference(target, property, 'changed')
  }

  if (desired.shape === 'additive') return

  for (const key of keys.items) {
    if (matched.has(key)) continue

    const target =
      key.columns.length === 1
        ? {
            kind: 'column' as const,
            relation: desired.identity,
            column: identities.member('column', key.columns[0]),
          }
        : relation

    if (checkEvidence(findings, target, property, key))
      findings.difference(target, property, 'extra')
  }
}

type ObservedIndex = { target: MigrationIndexTarget; index: CatalogIndex }

/** Missing or duplicate names prevent reliable by-name matching and exclusion. */
function observedIndexes(context: Context, indexes: CatalogSet<CatalogIndex>) {
  const { desired, findings, relation, identities } = context
  const byName = new Map<string, ObservedIndex>()

  if (indexes.coverage.state !== 'complete') {
    findings.issue(relation, 'index', 'incompleteEvidence')
    return
  }

  for (const index of indexes.items) {
    if (index.name.state !== 'present') {
      findings.issue(relation, 'index', 'incompleteEvidence')
      continue
    }

    const name = identities.member('index', index.name.value)
    const target = { kind: 'index' as const, relation: desired.identity, index: name }

    if (byName.has(name.comparisonKey)) {
      findings.issue(relation, 'index', 'ambiguousMatch')
      continue
    }

    byName.set(name.comparisonKey, { target, index })
  }

  if (byName.size === indexes.items.length) return byName
}

function sameDefinition(
  { index }: ObservedIndex,
  desired: DesiredSchemaSnapshotIndex,
  identities: CanonicalRelationIdentityModule,
) {
  return (
    index.unique === desired.unique &&
    arraysEqual(
      memberKeys('column', index.columns, identities),
      desired.columns.map((member) => member.comparisonKey),
    )
  )
}

/** Claim all candidates before comparing so a reused index never satisfies two targets. */
function compareIndexes(context: Context, indexes: CatalogSet<CatalogIndex>) {
  const { desired, findings, identities } = context
  const byName = observedIndexes(context, indexes)

  if (!byName) return

  const observed = [...byName.values()]
  const claims = new Map<ObservedIndex, number>()
  const matches = desired.indexes.map((index) => {
    const candidates =
      index.origin === 'generated'
        ? observed.filter((item) => sameDefinition(item, index, identities))
        : []

    const named = byName.get(index.name.comparisonKey)

    if (!candidates.length && named) candidates.push(named)

    for (const item of candidates) claims.set(item, (claims.get(item) ?? 0) + 1)
    return { index, candidates }
  })

  for (const { index, candidates } of matches) {
    const target = {
      kind: 'index' as const,
      relation: desired.identity,
      index: index.name,
    }

    const candidate = candidates.at(0)

    if (!candidate) findings.difference(target, 'index', 'missing')
    else if (candidates.length > 1 || claims.get(candidate) !== 1)
      findings.issue(target, 'index', 'ambiguousMatch')
    else if (
      checkEvidence(findings, target, 'index', candidate.index) &&
      !sameDefinition(candidate, index, identities)
    )
      findings.difference(target, 'index', 'changed')
  }

  for (const item of observed) {
    if (claims.has(item)) continue

    const { index, target } = item

    if (index.validity.state === 'present' && index.validity.value === 'invalid')
      findings.issue(target, 'index', 'unsupportedSemantics')
    else if (
      desired.shape === 'complete' &&
      checkEvidence(findings, target, 'index', index)
    )
      findings.difference(target, 'index', 'extra')
  }
}

/** Compare only the baseline's managed constraints and standalone indexes. */
export function compareDriftConstraints(
  desired: DesiredSchemaSnapshotTable,
  live: CatalogTable,
  identities: CanonicalRelationIdentityModule,
  findings: DriftFindings,
): void {
  const context: Context = {
    desired,
    identities,
    findings,
    relation: { kind: 'relation', relation: desired.identity },
  }

  comparePrimaryKey(context, live.primaryKey)
  compareColumnKeys(context, 'unique', live.uniqueConstraints)
  compareColumnKeys(context, 'reference', live.foreignKeys)
  compareIndexes(context, live.indexes)
}
