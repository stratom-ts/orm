import {
  baseTable,
  isTableHandle,
  occurrenceAlias,
  sourceColumnNames,
  tableColumns,
} from '@/defineTable'
import type { DialectQueryResolution, JoinAst, PredicateAst } from '@/dialects'
import type { RelationIdentityInput } from '@/schemas'
import { createReferenceResolver } from '@/schemas/tableColumns'
import type { AnySource } from '@/types/tableHandle'
import { QueryError } from '@/utils'

type JoinCandidate = {
  on: PredicateAst
  reference: NonNullable<JoinAst['reference']>
  description: string
}

/**
 * Formats authored relation intent for diagnostics.
 *
 * @param relation - Authored relation intent.
 */
function formatRelationInput(relation: RelationIdentityInput): string {
  const segments =
    relation.namespace?.map(
      ({ role, spelling }) => `${role}:${JSON.stringify(spelling)}`,
    ) ?? []

  segments.push(`relation:${JSON.stringify(relation.relation)}`)
  return `[${segments.join(', ')}]`
}

/**
 * Finds the unambiguous handle for a qualified table reference.
 *
 * @param query - Resolved query compilation and relation-member lookup operations.
 * @param handles - Table handles to search.
 * @param relation - Optional authored relation intent.
 *
 * @returns The uniquely matched registered table handle; absent or ambiguous matches
 *   throw.
 */
function findHandle(
  query: DialectQueryResolution,
  handles: readonly AnySource[],
  relation: RelationIdentityInput | undefined,
): AnySource {
  if (!relation) return handles[0]

  const matches =
    'cte' in relation || occurrenceAlias(relation)
      ? handles.filter((h) => h.getTableMetadata().relation === relation)
      : query.findRelationMatches(
          relation,
          handles
            .filter(isTableHandle)
            .filter((h) => !occurrenceAlias(h.getTableMetadata().relation)),
        )

  if (matches.length === 1) return matches[0]

  if (matches.length === 0) {
    throw new QueryError({
      message: `query relation ${formatRelationInput(relation)} is not available in this query`,
    })
  }

  throw new QueryError({
    message: `query relation ${formatRelationInput(relation)} is ambiguous in this query`,
  })
}

/**
 * Finds the unambiguous column owned by a matched handle.
 *
 * @param query - Resolved query compilation and relation-member lookup operations.
 * @param handle - Handle whose columns are being addressed.
 * @param column - Authored column spelling to resolve.
 * @param relation - Optional authored relation for diagnostics.
 *
 * @returns The unambiguous column owned by a matched handle.
 */
function findColumn(
  query: DialectQueryResolution,
  handle: AnySource,
  column: string,
  relation: RelationIdentityInput | undefined,
): string {
  const matches = isTableHandle(handle)
    ? query.findColumnMatches(handle, column)
    : sourceColumnNames(handle).filter((name) => name === column)

  const target = relation
    ? `${formatRelationInput(relation)}.${column}`
    : `${handle.getTableMetadata().name}.${column}`

  if (matches.length === 1) return matches[0]

  if (matches.length === 0) {
    throw new QueryError({
      message: `query column ${target} is not available in this query`,
    })
  }

  throw new QueryError({
    message: `query column ${target} is ambiguous in this query`,
  })
}

/**
 * Finds outgoing references to one target occurrence using the dialect's addressing
 * rules.
 */
function referenceJoinCandidates(
  query: DialectQueryResolution,
  source: AnySource,
  target: AnySource,
  resolveReference: ReturnType<typeof createReferenceResolver>,
): JoinCandidate[] {
  const candidates: JoinCandidate[] = []

  if (!isTableHandle(source) || !isTableHandle(target)) return candidates

  for (const [column, field] of tableColumns(source)) {
    const reference = resolveReference(field)

    if (
      !reference ||
      query.findRelationMatches(reference.target.relation, [baseTable(target)]).length ===
        0
    )
      continue

    const targetColumn = findColumn(
      query,
      target,
      reference.target.column,
      reference.target.relation,
    )

    const relation = source.getTableMetadata().relation
    const targetRelation = target.getTableMetadata().relation
    candidates.push({
      reference: { relation: reference.target.relation, occurrence: targetRelation },
      on: {
        kind: 'cmp',
        relation,
        column,
        op: 'eq',
        right: { relation: targetRelation, column: targetColumn },
      },
      description: `${formatRelationInput(relation)} (${occurrenceAlias(relation) ?? 'unaliased'}).${JSON.stringify(column)} -> ${formatRelationInput(targetRelation)} (${occurrenceAlias(targetRelation) ?? 'unaliased'}).${JSON.stringify(targetColumn)}`,
    })
  }

  return candidates
}

/** Infers one directed reference edge between the new occurrence and visible relations. */
function inferJoin(
  query: DialectQueryResolution,
  visible: readonly AnySource[],
  table: AnySource,
): Pick<JoinAst, 'on' | 'reference'> {
  const resolveReference = createReferenceResolver()
  const candidates: JoinCandidate[] = []

  for (const existing of visible) {
    candidates.push(...referenceJoinCandidates(query, existing, table, resolveReference))
    candidates.push(...referenceJoinCandidates(query, table, existing, resolveReference))
  }

  if (candidates.length === 1) {
    const { on, reference } = candidates[0]
    return { on, reference }
  }

  throw new QueryError({
    message:
      candidates.length === 0
        ? `No direct reference joins ${formatRelationInput(table.getTableMetadata().relation)} to the visible relations. Supply an explicit on predicate.`
        : `Ambiguous reference join: ${candidates.map(({ description }) => description).join('; ')}. Supply an explicit on predicate.`,
  })
}

export { findColumn, findHandle, formatRelationInput, inferJoin }
