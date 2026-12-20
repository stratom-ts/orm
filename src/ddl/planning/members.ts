import type {
  CanonicalIdentifier,
  CanonicalNamespaceSegment,
  CanonicalRelationIdentity,
  CanonicalRelationIdentityModule,
} from '@/migrations'
import { MigrationError, isErrorTag } from '@/utils'

import type {
  PlanningCatalogIndex,
  PlanningCatalogKeyConstraint,
} from '../planningCatalog'

/**
 * Compares strings by locale-independent UTF-16 code-unit order.
 *
 * @param left - First string to compare.
 * @param right - Second string to compare.
 */
function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1

  return 0
}

/**
 * Compares string arrays lexicographically using deterministic code-unit ordering.
 *
 * @param left - First ordered string collection.
 * @param right - Second ordered string collection.
 */
function compareStringArrays(left: readonly string[], right: readonly string[]): number {
  const length = Math.min(left.length, right.length)

  for (let index = 0; index < length; index++) {
    const result = compareCodeUnits(left[index], right[index])

    if (result !== 0) return result
  }

  return left.length - right.length
}

/**
 * Tests arrays for positional string equality without mutating either input.
 *
 * @param left - First ordered string collection.
 * @param right - Second ordered string collection.
 */
function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length && left.every((value, index) => value === right[index])
  )
}

/** Canonicalizes authored or catalog member spellings for semantic comparison. */
function memberKeys(
  role: 'column' | 'index',
  spellings: readonly string[],
  identities: CanonicalRelationIdentityModule,
): string[] {
  return spellings.map((spelling) => identities.member(role, spelling).comparisonKey)
}

/**
 * Normalizes referential actions for catalog-to-desired comparisons.
 *
 * @param action - Introspected or desired action, or undefined for the SQL default.
 */
function normalizeAction(action: string | undefined): string {
  return action?.toLowerCase() ?? 'no action'
}

/**
 * Checks whether a catalog object has complete, valid simple semantics.
 *
 * @param object - Catalog object whose semantic support is checked.
 */
function hasSupportedCatalogSemantics(
  object: PlanningCatalogIndex | PlanningCatalogKeyConstraint,
): boolean {
  return object.semanticCompleteness === 'supportedSimple' && object.isValid === true
}

/**
 * Canonicalizes a relation member name and reports which relation rejected it. Desired
 * and introspected names both pass here, so an unaddressable catalog name fails with its
 * owning relation rather than with a bare identifier message.
 *
 * @param relation - Canonical relation identity owning the member.
 * @param role - Member role.
 * @param spelling - Member spelling.
 * @param identities - Identity module used to canonicalize the member identifier.
 *
 * @throws {MigrationError} When the member cannot be addressed canonically.
 */
function memberIdentifier(
  relation: CanonicalRelationIdentity,
  role: 'column' | 'index',
  spelling: string,
  identities: CanonicalRelationIdentityModule,
): CanonicalIdentifier {
  try {
    return identities.member(role, spelling)
  } catch (cause) {
    if (!isErrorTag(cause, 'SchemaError')) throw cause

    throw new MigrationError({
      message: `Cannot address ${role} ${JSON.stringify(spelling)} of ${identities.format(
        relation,
      )}: ${cause.message}`,
      cause,
    })
  }
}

/**
 * Identifies one catalog-reported physical name within its namespace. Names sharing a
 * namespace share a reservation scope, so the same name reported twice is one object,
 * while a differently spelled name stays a separate object the registry can reject.
 *
 * @param namespace - Canonical namespace owning the name.
 * @param name - Reported physical name.
 */
function namespaceNameKey(
  namespace: readonly CanonicalNamespaceSegment[],
  name: string,
): string {
  return JSON.stringify([
    namespace.map((segment) => [segment.role, segment.identifier.comparisonKey]),
    name,
  ])
}

export {
  compareCodeUnits,
  compareStringArrays,
  arraysEqual,
  memberKeys,
  normalizeAction,
  hasSupportedCatalogSemantics,
  memberIdentifier,
  namespaceNameKey,
}
