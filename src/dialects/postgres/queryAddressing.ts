import { tableColumns } from '@/defineTable'
import type { RelationIdentityInput } from '@/schemas'
import type { TableHandle } from '@/types'

import type { ColumnQueryResolution } from '../columnQuery'
import { statementResolution } from '../columnQuery'
import type { DialectQueryResolution, DialectQueryResolveOptions } from '../types'

import type { PostgresQueryRelationResolver } from './compile'
import { compilePostgresQuery, createPostgresQueryRelationResolver } from './compile'
import type { SessionRequirement, SessionRequirements } from './sessionRequirements'
import { recordRequirement, relationSessionRequirement } from './sessionRequirements'

/**
 * Finds handles compatible with an authored relation and the required PostgreSQL session
 * evidence.
 *
 * @param handles - Registered handles used for relation and column resolution.
 * @param relation - Authored or canonical relation addressed by this operation.
 * @param resolveRelation - Resolves authored relation intent under the selected query
 *   namespace rules.
 *
 * @returns Handles compatible with an authored relation and the required PostgreSQL
 *   session evidence.
 */
function findPostgresQueryRelationMatches(
  handles: readonly TableHandle[],
  relation: RelationIdentityInput,
  resolveRelation: PostgresQueryRelationResolver,
): readonly Readonly<{ handle: TableHandle; requirement: SessionRequirement }>[] {
  const expected = resolveRelation(relation)

  return handles.flatMap((handle) => {
    const candidate = resolveRelation(handle.getTableMetadata().relation)
    const requirement = relationSessionRequirement(candidate, expected)
    return requirement === undefined ? [] : [{ handle, requirement }]
  })
}

/**
 * Finds registered table columns that address the same PostgreSQL member spelling.
 *
 * PostgreSQL query compilation quotes authored identifiers, so query-time member
 * addressing remains exact.
 *
 * @param handle - Table handle whose schema columns should be searched.
 * @param column - Authored column spelling to resolve.
 */
function findPostgresQueryColumnMatches(
  handle: TableHandle,
  column: string,
): readonly string[] {
  return tableColumns(handle).has(column) ? [column] : []
}

/**
 * Reference mappings use the registry resolution. Column lowering gets a private
 * copy of its requirements, discarded even when lowering or compilation throws.
 */
function resolvePostgresQuery(
  handles: readonly TableHandle[],
  options?: DialectQueryResolveOptions,
): ColumnQueryResolution {
  const registered = [...handles]
  const registration: SessionRequirements = new Map()
  const resolveRelation = createPostgresQueryRelationResolver(
    options?.registrationDefault,
  )

  function resolution(requirements: SessionRequirements): DialectQueryResolution {
    return {
      compile: (node) => compilePostgresQuery(node, resolveRelation, requirements),
      findRelationMatches(relation, candidates) {
        const matches = findPostgresQueryRelationMatches(
          candidates ?? registered,
          relation,
          resolveRelation,
        )

        if (candidates === undefined && matches.length === 1)
          recordRequirement(requirements, matches[0].requirement)

        return matches.map(({ handle }) => handle)
      },
      findColumnMatches: findPostgresQueryColumnMatches,
    }
  }

  return Object.freeze({
    ...resolution(registration),
    [statementResolution]: () => resolution(new Map(registration)),
  })
}

export { resolvePostgresQuery }
