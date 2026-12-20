import type { DeleteAst, InsertAst, SelectAst, UpdateAst } from '@/dialects'
import { contextualOperationError } from '@/operations'
import { QueryError } from '@/utils'

import { formatRelationInput } from './relations'

/** Adds query operation context to recognized execution failures and retains diagnostics. */
async function executeQueryOperation<T>(
  ast: SelectAst | InsertAst | UpdateAst | DeleteAst,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation()
  } catch (cause) {
    const action =
      ast.kind === 'select'
        ? 'select from'
        : ast.kind === 'insert'
          ? ast.conflict
            ? 'upsert into'
            : 'insert into'
          : ast.kind === 'update'
            ? 'update'
            : 'delete from'

    const message = `Failed to ${action} ${formatRelationInput(ast.relation)}`

    throw contextualOperationError(cause, message)
  }
}

/**
 * Returns the first row from an array, or throws when empty.
 *
 * @example
 *   const row = takeFirstOrThrow(rows, 'No rows returned from insert')
 *
 * @param rows - Array of result rows.
 * @param message - Error message when the array is empty.
 *
 * @returns The first row
 *
 * @throws QueryError - When the array is empty
 */
function takeFirstOrThrow<T>(rows: T[], message: string): T {
  const row = rows[0]

  if (row === undefined) {
    throw new QueryError({ message })
  }

  return row
}

export { executeQueryOperation, takeFirstOrThrow }
