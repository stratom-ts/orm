import { QueryError } from '@/utils'

import type { CompiledQuery } from '../types'

import type { PostgresQueryRelation } from './compile'

/**
 * An explicit database must match the connected database. When only one reference
 * to a relation specifies a database or schema, the session must supply that same
 * value for the unqualified reference.
 */
export type SessionRequirement = Readonly<{ database?: string; schema?: string }>
export type SessionRequirements = Map<string, SessionRequirement>

/**
 * Incompatible relations return undefined. Compatible relations require session
 * evidence only where one side omitted a namespace segment.
 */
export function relationSessionRequirement(
  left: PostgresQueryRelation,
  right: PostgresQueryRelation,
): SessionRequirement | undefined {
  if (left.table !== right.table) return undefined

  const requirement: { database?: string; schema?: string } = {}
  for (const role of ['database', 'schema'] as const) {
    if (left[role] === right[role]) continue
    if (left[role] !== undefined && right[role] !== undefined) return undefined

    requirement[role] = left[role] ?? right[role]
  }

  return requirement
}

export function recordRequirement(
  requirements: SessionRequirements,
  requirement: SessionRequirement,
): void {
  if (requirement.database !== undefined || requirement.schema !== undefined)
    requirements.set(JSON.stringify(requirement), Object.freeze(requirement))
}

/** Captures only this statement's session evidence, including its nested scopes. */
export function guardQuerySession(
  compiled: CompiledQuery,
  requirements: SessionRequirements,
): CompiledQuery {
  if (requirements.size === 0) return compiled

  const snapshot = Object.freeze([...requirements.values()])
  return {
    ...compiled,
    /**
     * Rejects execution on a session that does not satisfy the compiled query's identity
     * requirements.
     */
    assertSession(identity) {
      const namespace = identity.namespaceContext?.writableDefault
      const database =
        namespace?.find((segment) => segment.role === 'database')?.spelling ??
        identity.database

      const schema = namespace?.find((segment) => segment.role === 'schema')?.spelling

      for (const requirement of snapshot) {
        if (requirement.database !== undefined && requirement.database !== database) {
          throw new QueryError({
            message: `PostgreSQL query database ${JSON.stringify(requirement.database)} does not match executing database ${JSON.stringify(database)}`,
          })
        }

        if (requirement.schema !== undefined && requirement.schema !== schema) {
          throw new QueryError({
            message: `PostgreSQL query schema ${JSON.stringify(requirement.schema)} does not match executing current schema ${JSON.stringify(schema)}`,
          })
        }
      }
    },
  }
}
