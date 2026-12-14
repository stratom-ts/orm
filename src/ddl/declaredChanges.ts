import { resolveDialect } from '@/dialects'
import type { CanonicalRelationIdentityModule } from '@/migrations/canonicalRelationIdentity'
import { isErrorTag } from '@/utils/error'

import type {
  DesiredSchemaComparison,
  DesiredSchemaComparisonIssue,
  DesiredSchemaComparisonOptions,
  DesiredSchemaDifference,
} from './declaredChangesTypes'
import { compareDeclaredMembers } from './declaredMembers'
import { projectDeclaredRenames } from './declaredRenames'
import { checkValidatedCompatibility } from './desiredSchemaCompatibility'
import {
  unsupportedSnapshotVersion,
  validateDesiredSchemaSnapshot,
} from './desiredSchemaSnapshotCodec'
import type {
  DesiredSchemaSnapshot,
  DesiredSchemaSnapshotTable,
} from './desiredSchemaSnapshotTypes'
import {
  compareCodeUnits,
  compareMigrationTargets,
  compareNamespaces,
} from './migrationPlan'

type Unavailable = Extract<DesiredSchemaComparison, { status: 'unavailable' }>
type Redaction = Extract<DesiredSchemaComparisonIssue, { code: 'redactedDefault' }>

/** Never echo rejected input, which can contain sensitive SQL or literals. */
function decode(
  snapshot: DesiredSchemaSnapshot,
  input: 'previous' | 'current',
): DesiredSchemaSnapshot | Unavailable {
  try {
    return validateDesiredSchemaSnapshot(snapshot)
  } catch (cause) {
    if (!isErrorTag(cause, 'SchemaError')) throw cause

    const unsupported = unsupportedSnapshotVersion(snapshot)
    return {
      status: 'unavailable',
      compatibility: null,
      differences: [],
      issues: [{ code: unsupported ? 'unsupportedFormat' : 'invalidSnapshot', input }],
    }
  }
}

/**
 * Merge unique, canonically ordered snapshot sets without flattening their identities.
 *
 * @yields The previous and current declaration, with undefined on the missing side.
 */
function* pairs<T>(
  left: readonly T[],
  right: readonly T[],
  compare: (a: T, b: T) => number,
) {
  let i = 0
  let j = 0
  while (i < left.length && j < right.length) {
    const order = compare(left[i], right[j])

    if (order < 0) yield [left[i++], undefined] as const
    else if (order > 0) yield [undefined, right[j++]] as const
    else yield [left[i++], right[j++]] as const
  }

  while (i < left.length) yield [left[i++], undefined] as const
  while (j < right.length) yield [undefined, right[j++]] as const
}

function compareOwnership(
  previous: DesiredSchemaSnapshot['ownership'],
  current: DesiredSchemaSnapshot['ownership'],
  identities: CanonicalRelationIdentityModule,
): DesiredSchemaDifference[] {
  const differences: DesiredSchemaDifference[] = []
  const namespaces = pairs(
    previous.completeNamespaces,
    current.completeNamespaces,
    compareNamespaces,
  )

  for (const [before, after] of namespaces) {
    if (before && after) continue

    differences.push({
      target: { kind: 'namespace', namespace: after ?? before },
      property: 'ownership',
      kind: 'changed',
      before: before ? 'completeNamespace' : null,
      after: after ? 'completeNamespace' : null,
    })
  }

  const absent = pairs(previous.absentRelations, current.absentRelations, (a, b) =>
    identities.compare(a, b),
  )

  for (const [before, after] of absent) {
    if (before && after) continue

    differences.push({
      target: { kind: 'relation', relation: after ?? before },
      property: 'ownership',
      kind: 'changed',
      before: before ? 'absent' : null,
      after: after ? 'absent' : null,
    })
  }

  return differences
}

/** Compare the original property map independently of physical rename projection. */
function compareMappings(
  previous: DesiredSchemaSnapshotTable,
  projected: DesiredSchemaSnapshotTable,
  current: DesiredSchemaSnapshotTable,
): DesiredSchemaDifference[] {
  const properties = new Map(previous.columns.map((column) => [column.property, column]))
  // Projection changes physical identifiers but retains the source property.
  const members = new Map(
    projected.columns.map(({ identifier, property }) => [
      identifier.comparisonKey,
      properties.get(property)!,
    ]),
  )

  const differences: DesiredSchemaDifference[] = []
  for (const { property, identifier } of current.columns) {
    const source = members.get(identifier.comparisonKey)
    const before =
      source && source.identifier.comparisonKey !== identifier.comparisonKey
        ? source
        : (properties.get(property) ?? source)

    if (
      !before ||
      (before.property === property && before.identifier.spelling === identifier.spelling)
    )
      continue

    differences.push({
      target: { kind: 'column', relation: current.identity, column: identifier },
      property: 'columnMapping',
      kind: 'changed',
      before: { property: before.property, identifier: before.identifier },
      after: { property, identifier },
    })
  }

  return differences
}

/** A changed registration set can change scope while remaining comparable offline. */
function compareTables(
  previous: DesiredSchemaSnapshot,
  current: DesiredSchemaSnapshot,
  projected: readonly DesiredSchemaSnapshotTable[],
  identities: CanonicalRelationIdentityModule,
) {
  const differences = compareOwnership(previous.ownership, current.ownership, identities)
  const original = identities.createRegistry<DesiredSchemaSnapshotTable>()
  for (const table of previous.tables) original.set(table.identity, table)
  const tables = pairs(projected, current.tables, (a, b) =>
    identities.compare(a.identity, b.identity),
  )

  for (const [before, after] of tables) {
    const target = { kind: 'relation' as const, relation: (after ?? before).identity }

    if (!before) {
      differences.push({
        target,
        property: 'relation',
        kind: 'added',
        before: null,
        after,
      })

      continue
    }

    if (!after) {
      differences.push({
        target,
        property: 'relation',
        kind: 'removed',
        before: original.get(before.identity)!,
        after: null,
      })

      continue
    }

    if (before.shape !== after.shape)
      differences.push({
        target,
        property: 'ownership',
        kind: 'changed',
        before: before.shape,
        after: after.shape,
      })

    differences.push(...compareMappings(original.get(before.identity)!, before, after))
    differences.push(...compareDeclaredMembers(before, after, identities))
  }

  return differences
}

/** Check both sides, including columns in newly registered or removed tables. */
function redactions(
  previous: readonly DesiredSchemaSnapshotTable[],
  current: readonly DesiredSchemaSnapshotTable[],
  identities: CanonicalRelationIdentityModule,
): Redaction[] {
  const issues: Redaction[] = []
  const seen = identities.createRegistry<Set<string>>()
  for (const { identity, columns } of [...current, ...previous]) {
    const keys = seen.get(identity) ?? new Set<string>()
    seen.set(identity, keys)
    const redacted = columns.filter(
      (column) =>
        column.databaseDefault.kind === 'redacted' &&
        !keys.has(column.identifier.comparisonKey),
    )

    for (const { identifier } of redacted) {
      keys.add(identifier.comparisonKey)

      issues.push({
        code: 'redactedDefault',
        target: { kind: 'column', relation: identity, column: identifier },
      })
    }
  }

  return issues.sort((a, b) => compareMigrationTargets(a.target, b.target))
}

function declaredDifferences(
  left: DesiredSchemaSnapshot,
  right: DesiredSchemaSnapshot,
  projection: ReturnType<typeof projectDeclaredRenames>,
  identities: CanonicalRelationIdentityModule,
): DesiredSchemaDifference[] {
  const differences = compareTables(left, right, projection.tables, identities)
  for (const { target, from } of projection.applied)
    differences.push({
      target,
      kind: 'renamed',
      property: 'column',
      before: from,
      after: target.column,
    })

  return differences.sort(
    (a, b) =>
      compareMigrationTargets(a.target, b.target) ||
      compareCodeUnits(a.property, b.property) ||
      compareCodeUnits(a.kind, b.kind),
  )
}

/**
 * Compares two declarations offline. Only a complete comparison can prove equality.
 * Explicit renames describe intent and do not establish database lineage or safety.
 */
function compareDesiredSchemas(
  previous: DesiredSchemaSnapshot,
  current: DesiredSchemaSnapshot,
  options: DesiredSchemaComparisonOptions = {},
): DesiredSchemaComparison {
  const left = decode(previous, 'previous')

  if ('status' in left) return left

  const right = decode(current, 'current')

  if ('status' in right) return right

  const compatibility = checkValidatedCompatibility(left, right)

  if (!compatibility.declaredChangesCompatible)
    return {
      status: 'unavailable',
      compatibility,
      differences: [],
      issues: [{ code: 'incompatibleEnvironment' }],
    }

  const identities = resolveDialect(right.dialect).identity.create({
    context: right.profile.namespaceContext,
  })

  let projection
  try {
    projection = projectDeclaredRenames(
      left,
      right,
      options.renames === undefined ? [] : options.renames,
      identities,
    )
  } catch (cause) {
    if (!isErrorTag(cause, 'SchemaError')) throw cause

    return {
      status: 'unavailable',
      compatibility,
      differences: [],
      issues: [{ code: 'invalidRename' }],
    }
  }

  const differences = declaredDifferences(left, right, projection, identities)

  if (compatibility.comparison === 'unavailable')
    return {
      status: 'incomplete',
      compatibility,
      differences,
      issues: redactions(projection.tables, right.tables, identities),
    }

  return { status: 'complete', compatibility, differences, issues: [] }
}

export { compareDesiredSchemas, redactions }
