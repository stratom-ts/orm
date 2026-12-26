import { isTableHandle } from '@/defineTable'
import type { RelationIdentityInput } from '@/schemas'
import type { AnySource, AnyTable } from '@/types/tableHandle'
import { SchemaError } from '@/utils'

import type { CreateDatabaseConfig } from './types'

/**
 * Formats a structured authored relation for diagnostics.
 *
 * @param relation - Structured authored relation intent.
 */
function formatAuthoredRelation(relation: RelationIdentityInput): string {
  const segments =
    relation.namespace?.map(
      ({ role, spelling }) => `${role}:${JSON.stringify(spelling)}`,
    ) ?? []

  segments.push(`relation:${JSON.stringify(relation.relation)}`)
  return `[${segments.join(', ')}]`
}

/** Exact authored relation key used before dialect/session resolution. */
function authoredRelationKey(info: ReturnType<AnyTable['getTableMetadata']>): string {
  return JSON.stringify([
    info.relation.namespace?.map((segment) => [segment.role, segment.spelling]),
    info.relation.relation,
  ])
}

/**
 * Asserts that all schemas are valid table handles with unique keys.
 *
 * @example
 *   assertHandles(config)
 *
 * @param config - Database options with the handles to validate.
 *
 * @throws SchemaError - When a value is not a table handle or keys are duplicated.
 */
function assertHandles(config: CreateDatabaseConfig<readonly AnyTable[]>): void {
  const { schemas } = config
  const seen = new Set<string>()

  for (const schema of schemas) {
    if (!isTableHandle(schema)) {
      throw new SchemaError({
        message: 'createDatabase schemas must be table handles from defineTable()',
      })
    }

    const info = schema.getTableMetadata()
    const key = authoredRelationKey(info)

    if (seen.has(key)) {
      throw new SchemaError({
        message: `duplicate table registration for ${formatAuthoredRelation(info.relation)}`,
      })
    }

    seen.add(key)
  }
}

/** Checks registration by exact authored relation identity. */
function createRegistrationCheck(
  schemas: readonly AnyTable[],
): (handle: AnyTable) => boolean {
  const registry = new Set<string>()

  for (const handle of schemas) {
    const info = handle.getTableMetadata()
    registry.add(authoredRelationKey(info))
  }

  /**
   * Checks whether a table handle's authored relation is registered.
   *
   * @param handle - Table handle to check.
   */
  const isRegistered = (handle: AnyTable): boolean => {
    const info = handle.getTableMetadata()
    return registry.has(authoredRelationKey(info))
  }

  return isRegistered
}

/**
 * Rejects operations on handles absent from the client's registration.
 *
 * @param handle - Table handle whose schema and relation metadata are required.
 * @param method - Public client method named in invalid-handle diagnostics.
 * @param isRegistered - Predicate checking whether the table handle belongs to this
 *   client.
 */
function assertRegisteredHandle(
  handle: AnySource,
  method: 'from' | 'insert' | 'update' | 'delete',
  isRegistered: (handle: AnyTable) => boolean,
): asserts handle is AnyTable {
  if (!isTableHandle(handle)) {
    throw new SchemaError({
      message: `db.${method}() expects a table handle from defineTable()`,
    })
  }

  if (!isRegistered(handle)) {
    const info = handle.getTableMetadata()
    throw new SchemaError({
      message: `table ${formatAuthoredRelation(info.relation)} is not registered on this client; pass it in createDatabase({ schemas })`,
    })
  }
}

export { assertHandles, assertRegisteredHandle, createRegistrationCheck }
