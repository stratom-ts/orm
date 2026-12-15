import { resolveDialect } from '@/dialects'
import type {
  CanonicalNamespaceSegment,
  CanonicalRelationIdentity,
} from '@/migrations/canonicalRelationIdentity'

import { validateDesiredSchemaSnapshot } from './desiredSchemaSnapshotCodec'
import type {
  DesiredSchemaCompatibility,
  DesiredSchemaCompatibilityReason,
  DesiredSchemaSnapshot,
} from './desiredSchemaSnapshotTypes'

/** Preserve namespace boundaries, including legal dots and quotes inside names. */
function namespaceKey(namespace: readonly CanonicalNamespaceSegment[]): string {
  return JSON.stringify(
    namespace.map(({ role, identifier }) => [role, identifier.comparisonKey]),
  )
}

function relationKey(identity: CanonicalRelationIdentity): string {
  return JSON.stringify([
    namespaceKey(identity.namespace),
    identity.relation.comparisonKey,
  ])
}

/** Resolve each input under its own validated environment. Omission remains distinct. */
function contextKeys({ dialect, profile }: DesiredSchemaSnapshot) {
  const identities = resolveDialect(dialect).identity.create({
    context: profile.namespaceContext,
  })

  return {
    writable: namespaceKey(identities.resolveNamespace()),
    registration: profile.registrationDefault
      ? namespaceKey(identities.resolveNamespace(profile.registrationDefault))
      : null,
  }
}

/** Complete namespaces already cover complete members and explicit absences there. */
function effectiveScope(snapshot: DesiredSchemaSnapshot) {
  const namespaces = new Set(snapshot.ownership.completeNamespaces.map(namespaceKey))
  const covered = (identity: CanonicalRelationIdentity) =>
    namespaces.has(namespaceKey(identity.namespace))

  return JSON.stringify([
    [...namespaces],
    snapshot.ownership.absentRelations
      .filter((identity) => !covered(identity))
      .map(relationKey),
    snapshot.tables
      .filter(({ shape, identity }) => shape === 'additive' || !covered(identity))
      .map(({ identity, shape }) => [relationKey(identity), shape]),
  ])
}

/**
 * Compare only shared registrations. A new or removed column changes the whole
 * fingerprint.
 */
function hasRemappedColumns(
  previous: DesiredSchemaSnapshot,
  current: DesiredSchemaSnapshot,
) {
  const tables = new Map(
    previous.tables.map((table) => [relationKey(table.identity), table]),
  )

  return current.tables.some((table) => {
    const before = tables.get(relationKey(table.identity))

    if (!before) return false

    const names = new Map(
      before.columns.map(({ property, identifier }) => [property, identifier.spelling]),
    )

    return table.columns.some(
      ({ property, identifier }) =>
        names.has(property) && names.get(property) !== identifier.spelling,
    )
  })
}

function hasRedactedDefault(snapshot: DesiredSchemaSnapshot): boolean {
  return snapshot.tables.some((table) =>
    table.columns.some((column) => column.databaseDefault.kind === 'redacted'),
  )
}

/** The offline comparator also needs the canonical, validated inputs for its walk. */
export function checkValidatedCompatibility(
  left: DesiredSchemaSnapshot,
  right: DesiredSchemaSnapshot,
): DesiredSchemaCompatibility {
  const reasons: DesiredSchemaCompatibilityReason[] = []
  const from = contextKeys(left)
  const to = contextKeys(right)

  if (left.dialect !== right.dialect) reasons.push('dialect')

  if (left.profile.identityAdapter !== right.profile.identityAdapter)
    reasons.push('identityAdapter')

  if (from.writable !== to.writable) reasons.push('namespaceContext')
  if (from.registration !== to.registration) reasons.push('registrationDefault')

  const declaredChangesCompatible = reasons.length === 0

  if (declaredChangesCompatible) {
    if (hasRemappedColumns(left, right)) reasons.push('columnMapping')
    if (effectiveScope(left) !== effectiveScope(right)) reasons.push('ownership')
  }

  const baselineScopeCompatible = reasons.length === 0
  const redacted = hasRedactedDefault(left) || hasRedactedDefault(right)

  if (redacted) reasons.push('redactedDefault')

  return {
    declaredChangesCompatible,
    baselineScopeCompatible,
    comparison: declaredChangesCompatible && !redacted ? 'available' : 'unavailable',
    reasons,
  }
}

/**
 * Checks whether two validated declarations share an environment and ownership scope.
 * Compatibility never establishes database provenance, convergence or execution
 * permission.
 */
export function checkDesiredSchemaCompatibility(
  previous: DesiredSchemaSnapshot,
  current: DesiredSchemaSnapshot,
): DesiredSchemaCompatibility {
  return checkValidatedCompatibility(
    validateDesiredSchemaSnapshot(previous),
    validateDesiredSchemaSnapshot(current),
  )
}
