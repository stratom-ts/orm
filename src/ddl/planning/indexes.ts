import type { DialectNaming } from '@/dialects'
import type {
  CanonicalIdentifier,
  CanonicalRelationIdentity,
  CanonicalRelationIdentityModule,
  PhysicalNameRegistry,
} from '@/migrations'
import type { ResolvedColumnNames } from '@/schemas/physicalColumn'
import { physicalColumnName } from '@/schemas/physicalColumn'
import type { AnyTable } from '@/types/tableHandle'
import { MigrationError } from '@/utils'

import type { PlanningCatalogIndex as CatalogIndex } from '../planningCatalog'

import {
  arraysEqual,
  compareCodeUnits,
  compareStringArrays,
  hasSupportedCatalogSemantics,
  memberIdentifier,
  memberKeys,
  namespaceNameKey,
} from './members'
import type { MigrationIndexTarget, MigrationStep, PlanningIssue } from './types'

type DesiredIndex = Readonly<{
  name: CanonicalIdentifier
  columns: readonly CanonicalIdentifier[]
  unique: boolean
  origin: 'explicit' | 'generated'
}>

type IndexRepair = Readonly<{
  target: MigrationIndexTarget
  from: MigrationIndexTarget
}>

type IndexPlanning = Readonly<{
  identity: CanonicalRelationIdentity
  identities: CanonicalRelationIdentityModule
  physicalNames: PhysicalNameRegistry
  steps: MigrationStep[]
}>

type IndexReconciliation = IndexPlanning &
  Readonly<{
    shape: 'complete' | 'additive'
    issues: PlanningIssue[]
    indexRepairs: IndexRepair[]
  }>

/**
 * Normalizes desired indexes and fills omitted names and uniqueness flags.
 *
 * @param handle - Desired table containing index declarations.
 * @param identity - Canonical identity of the desired table.
 * @param naming - Selected member's physical naming rules.
 */
function desiredIndexes(
  handle: AnyTable,
  identity: CanonicalRelationIdentity,
  naming: DialectNaming,
  identities: CanonicalRelationIdentityModule,
  columnNames?: ResolvedColumnNames,
): DesiredIndex[] {
  const info = handle.getTableMetadata()
  return (info.indexes ?? [])
    .map((index) => {
      const unique = index.unique ?? false
      return {
        name: identities.member(
          'index',
          index.name ??
            naming.generate({
              kind: 'index',
              owner: identity,
              columns: index.columns.map((column) =>
                physicalColumnName(handle, column, columnNames),
              ),
              unique,
            }),
        ),
        columns: index.columns.map((column) =>
          identities.member('column', physicalColumnName(handle, column, columnNames)),
        ),
        unique,
        origin: index.name === undefined ? ('generated' as const) : ('explicit' as const),
      }
    })
    .sort(
      (left, right) =>
        compareCodeUnits(left.name.comparisonKey, right.name.comparisonKey) ||
        compareCodeUnits(left.name.spelling, right.name.spelling) ||
        compareStringArrays(
          left.columns.map((column) => column.comparisonKey),
          right.columns.map((column) => column.comparisonKey),
        ) ||
        Number(left.unique) - Number(right.unique),
    )
}

/**
 * Checks canonical index names and their desired column references.
 *
 * @param indexes - Observed or desired indexes to validate, reserve, or reconcile.
 * @param identities - Canonical identity operations for the resolved namespace context.
 * @param identity - Canonical relation or physical-session identity used by this
 *   operation.
 * @param naming - Physical-name generation, validation, and uniqueness rules.
 */
function validateDesiredIndexes(
  indexes: readonly DesiredIndex[],
  identities: CanonicalRelationIdentityModule,
  identity: CanonicalRelationIdentity,
  naming: DialectNaming,
): void {
  for (let index = 1; index < indexes.length; index++) {
    const previous = indexes[index - 1]
    const current = indexes[index]

    if (previous.name.comparisonKey !== current.name.comparisonKey) continue

    throw new MigrationError({
      message: `Duplicate desired indexes ${identities.format(identity, {
        role: 'index',
        spelling: previous.name.spelling,
      })} and ${identities.format(identity, {
        role: 'index',
        spelling: current.name.spelling,
      })}`,
    })
  }

  for (const index of indexes) {
    if (index.origin === 'explicit') {
      naming.validate(index.name.spelling, 'explicit index name')
    }
  }
}

/**
 * Builds the structured target for one relation index.
 *
 * @param relation - Canonical relation identity.
 * @param index - Index spelling.
 * @param identities - Identity module used to canonicalize the index identifier.
 */
function indexTarget(
  relation: CanonicalRelationIdentity,
  index: string,
  identities: CanonicalRelationIdentityModule,
): MigrationIndexTarget {
  return {
    kind: 'index',
    relation,
    index: memberIdentifier(relation, 'index', index, identities),
  }
}

/** Reservation and reconciliation choose the same spelling for duplicate keys. */
function orderedCatalogIndexes(
  indexes: readonly CatalogIndex[],
  identity: CanonicalRelationIdentity,
  identities: CanonicalRelationIdentityModule,
) {
  return indexes
    .map((index) => ({
      index,
      identifier: memberIdentifier(identity, 'index', index.name, identities),
    }))
    .sort(
      (left, right) =>
        compareCodeUnits(left.identifier.comparisonKey, right.identifier.comparisonKey) ||
        compareCodeUnits(left.identifier.spelling, right.identifier.spelling),
    )
}

/** Reserves canonically unique catalog indexes while recognizing every spelling. */
function reserveCatalogIndexes(
  indexes: readonly CatalogIndex[],
  identity: CanonicalRelationIdentity,
  identities: CanonicalRelationIdentityModule,
  physicalNames: PhysicalNameRegistry,
  representedCatalogNames: Set<string>,
): void {
  for (const index of indexes) {
    representedCatalogNames.add(namespaceNameKey(identity.namespace, index.name))
  }

  const reserved = new Set<string>()
  for (const { index, identifier } of orderedCatalogIndexes(
    indexes,
    identity,
    identities,
  )) {
    if (reserved.has(identifier.comparisonKey)) continue

    reserved.add(identifier.comparisonKey)

    physicalNames.reserve({
      kind: 'index',
      owner: identity,
      name: index.name,
      token: `catalog:${namespaceNameKey(identity.namespace, index.name)}`,
      description: `catalog index ${JSON.stringify(index.name)}`,
    })
  }
}

/**
 * A repair can reuse its own catalog reservation, but must reserve a new name before
 * cleanup.
 */
function appendIndexCreation(
  { identity, identities, physicalNames, steps }: IndexPlanning,
  index: DesiredIndex,
  from?: MigrationIndexTarget,
): MigrationIndexTarget {
  if (from?.index.comparisonKey !== index.name.comparisonKey) {
    physicalNames.reserve({
      kind: 'index',
      owner: identity,
      name: index.name.spelling,
      token: `${index.origin}-index:${identities.format(identity)}:${JSON.stringify(index.columns.map((column) => column.comparisonKey))}:${index.unique}`,
      description: `${index.origin} index ${JSON.stringify(index.name.spelling)}`,
    })
  }

  const target: MigrationIndexTarget = {
    kind: 'index',
    relation: identity,
    index: index.name,
  }

  steps.push({
    kind: 'create_index',
    target,
    columns: index.columns,
    unique: index.unique,
  })

  return target
}

/** Compare the ordered physical members independently of name, support and validity. */
function sameIndexDefinition(
  current: { unique: boolean; columns: readonly string[] },
  desired: Pick<DesiredIndex, 'columns' | 'unique'>,
  identities: CanonicalRelationIdentityModule,
): boolean {
  return (
    current.unique === desired.unique &&
    arraysEqual(
      memberKeys('column', current.columns, identities),
      desired.columns.map((column) => column.comparisonKey),
    )
  )
}

/** An invalid index needs supported, known semantics before planning can propose recovery. */
function isRepairableIndex(index: CatalogIndex): boolean {
  return index.semanticCompleteness === 'supportedSimple' && index.isInvalid === true
}

function reportUnsupportedIndex(
  { identity, identities, issues }: IndexReconciliation,
  current: CatalogIndex,
  key: string,
): void {
  issues.push({
    identity,
    target: key,
    property: 'unsupported_catalog_semantics',
    message: `Unsupported index catalog semantics for ${identities.format(identity, {
      role: 'index',
      spelling: current.name,
    })}`,
  })
}

function collectLiveIndexes(input: IndexReconciliation, live: readonly CatalogIndex[]) {
  const { identity, identities, issues, shape } = input
  const indexes = new Map<string, CatalogIndex>()

  for (const { index, identifier } of orderedCatalogIndexes(live, identity, identities)) {
    const key = identifier.comparisonKey

    if (indexes.has(key)) {
      issues.push({
        identity,
        target: key,
        property: 'duplicate_catalog_index',
        message: `Duplicate catalog index ${identities.format(identity, {
          role: 'index',
          spelling: index.name,
        })}`,
      })

      continue
    }

    indexes.set(key, index)

    if (
      shape === 'complete' &&
      !hasSupportedCatalogSemantics(index) &&
      !isRepairableIndex(index)
    )
      reportUnsupportedIndex(input, index, key)
  }

  return indexes
}

/** Generated names prefer a unique semantic match. Explicit names always bind by key. */
function findDesiredIndex(
  { identity, identities, issues }: IndexReconciliation,
  liveIndexes: ReadonlyMap<string, CatalogIndex>,
  index: DesiredIndex,
): CatalogIndex | 'ambiguous' | undefined {
  if (index.origin === 'generated') {
    const semanticMatches = [...liveIndexes.values()].filter((candidate) =>
      sameIndexDefinition(candidate, index, identities),
    )

    if (semanticMatches.length > 1) {
      issues.push({
        identity,
        target: index.name.comparisonKey,
        property: 'ambiguous_semantic_match',
        message: `Ambiguous index semantic match for ${identities.format(identity, {
          role: 'index',
          spelling: index.name.spelling,
        })}`,
      })

      return 'ambiguous'
    }

    if (semanticMatches.length === 1) return semanticMatches[0]
  }

  return liveIndexes.get(index.name.comparisonKey)
}

/** Check semantics before allowing the definition to satisfy or repair a desired index. */
function reconcileDesiredIndex(
  input: IndexReconciliation,
  index: DesiredIndex,
  liveIndexes: ReadonlyMap<string, CatalogIndex>,
  claimed: Set<string>,
): void {
  const { identity, identities, issues, indexRepairs } = input
  const current = findDesiredIndex(input, liveIndexes, index)

  if (current === 'ambiguous') return

  if (!current) {
    appendIndexCreation(input, index)
    return
  }

  const key = identities.member('index', current.name).comparisonKey
  claimed.add(key)

  const repairable = isRepairableIndex(current)

  if (!hasSupportedCatalogSemantics(current) && !repairable) {
    // Complete ownership already reported unsupported objects during registration.
    if (input.shape === 'additive') reportUnsupportedIndex(input, current, key)

    return
  }

  if (!sameIndexDefinition(current, index, identities)) {
    issues.push({
      identity,
      target: index.name.comparisonKey,
      property: 'index_definition',
      message: `Unsupported index definition change for ${identities.format(identity, {
        role: 'index',
        spelling: index.name.spelling,
      })}`,
    })

    return
  }

  if (repairable) {
    const from = indexTarget(identity, current.name, identities)
    const target = appendIndexCreation(input, index, from)
    indexRepairs.push({ target, from })
  }
}

/**
 * Reconcile one relation's standalone indexes, retaining observed repair targets
 * privately.
 */
function reconcileIndexes(
  input: IndexReconciliation,
  desired: readonly DesiredIndex[],
  live: readonly CatalogIndex[],
): void {
  const { identity, identities, shape, steps, issues } = input
  const liveIndexes = collectLiveIndexes(input, live)
  const claimed = new Set<string>()
  for (const index of desired) reconcileDesiredIndex(input, index, liveIndexes, claimed)

  for (const index of live) {
    const key = identities.member('index', index.name).comparisonKey

    if (claimed.has(key)) continue

    if (isRepairableIndex(index))
      issues.push({
        identity,
        target: key,
        property: 'unsupported_catalog_semantics',
        message: `Unmatched invalid index ${identities.format(identity, { role: 'index', spelling: index.name })} requires inspection`,
      })

    if (shape === 'complete') {
      steps.push({
        kind: 'drop_index',
        target: indexTarget(identity, index.name, identities),
      })
    }
  }
}

export type { DesiredIndex, IndexRepair }

export {
  desiredIndexes,
  validateDesiredIndexes,
  reserveCatalogIndexes,
  appendIndexCreation,
  sameIndexDefinition,
  reconcileIndexes,
}
