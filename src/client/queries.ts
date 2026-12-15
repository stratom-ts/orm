import type { DialectQueryResolution } from '@/dialects'
import type {
  DeleteBuilder,
  InsertBuilder,
  InsertValuesBuilder,
  QueryBuilder,
  UpdateBuilder,
  UpdateSetBuilder,
} from '@/query'
import {
  createDeleteBuilder,
  createInsertBuilder,
  createTableBuilder,
  createUpdateBuilder,
  validateInsertRow,
} from '@/query'
import { prepareUpdatePatch } from '@/query/arithmetic'
import { createCteMethods, cteAttachments, cteBase, cteDefinitions } from '@/query/cte'
import type { TableHandle } from '@/types'
import type { CteHandle } from '@/types/cte'
import type { ReadSource } from '@/types/tableHandle'
import type { InferSelect } from '@/types/views'
import { QueryError } from '@/utils/error'

import { assertRegisteredHandle } from './registration'
import type { Db } from './types'

type ClientQueryContext = Omit<Parameters<typeof createTableBuilder>[0], 'handle'> & {
  query: DialectQueryResolution
  ensureClientOpen: () => void
  isRegistered: (handle: TableHandle) => boolean
}

/**
 * Creates a read builder after checking the handle's registration.
 *
 * @param handle - Table handle whose schema and relation metadata are required.
 * @param context - Resolved namespace, client, or session dependencies used by this
 *   operation.
 *
 * @returns A table query builder with the client's execution and value-mapping context.
 */
function queryFrom<THandle extends ReadSource>(
  handle: THandle,
  context: ClientQueryContext,
): QueryBuilder<THandle> {
  const { dialect, query, mapper, executor, isRegistered } = context
  context.ensureClientOpen()

  const cte = cteDefinitions.get(cteBase(handle))

  if (cte) {
    if (cte.owner !== executor)
      throw new QueryError({ message: 'CTEs must share the same client scope' })
  } else {
    assertRegisteredHandle(handle, 'from', isRegistered)
  }

  return createTableBuilder<THandle>({
    handle,
    dialect,
    query,
    executor,
    mapper,
  })
}

/**
 * Creates an insert entry point with schema validation and value mapping.
 *
 * @param handle - Table handle whose schema and relation metadata are required.
 * @param context - Resolved namespace, client, or session dependencies used by this
 *   operation.
 *
 * @returns An insert entry point using the registered handle's validation and value
 *   mapping.
 */
function insertInto<THandle extends TableHandle>(
  handle: THandle,
  context: ClientQueryContext,
): InsertValuesBuilder<THandle> {
  const { dialect, query, mapper, executor, isRegistered } = context
  context.ensureClientOpen()

  const info = assertRegisteredHandle(handle, 'insert', isRegistered)

  return {
    /**
     * Supplies one or more rows for the insert.
     *
     * @example
     *   const rows = [{ name: 'Alice' }, { name: 'Bob' }]
     *   await db.insert(User).values(rows).execute()
     *
     * @param rowOrRows - Insert row or non-empty array of rows.
     */
    values: (rowOrRows) => {
      const list = Array.isArray(rowOrRows) ? rowOrRows : [rowOrRows]

      if (list.length === 0) {
        throw new QueryError({
          message: `insert into "${info.name}" requires at least one row`,
        })
      }

      const validated = list.map((row) => validateInsertRow(handle, row))
      return createInsertBuilder({
        handle,
        dialect,
        query,
        executor,
        mapper,
        rows: validated,
        returning: { kind: 'all' },
      }) as InsertBuilder<THandle, InferSelect<THandle>>
    },
  }
}

/**
 * Creates an update entry point with patch validation and value mapping.
 *
 * @param handle - Table handle whose schema and relation metadata are required.
 * @param context - Resolved namespace, client, or session dependencies used by this
 *   operation.
 *
 * @returns An update entry point using the registered handle's writable-column
 *   validation.
 */
function updateTable<THandle extends TableHandle>(
  handle: THandle,
  context: ClientQueryContext,
): UpdateSetBuilder<THandle> {
  const { dialect, query, mapper, executor, isRegistered } = context
  context.ensureClientOpen()
  assertRegisteredHandle(handle, 'update', isRegistered)
  return {
    /**
     * Supplies the column patch for the update.
     *
     * @example
     *   await db.update(User).set({ name: 'Bob' }).where(User.id, 'eq', 1).execute()
     *
     * @param patch - Non-empty patch of updatable columns.
     */
    set: (patch) => {
      const validated = prepareUpdatePatch(handle, patch, mapper)
      return createUpdateBuilder({
        handle,
        dialect,
        query,
        executor,
        mapper,
        patch: validated,
        allowAll: false,
        returning: { kind: 'all' },
      }) as UpdateBuilder<THandle, InferSelect<THandle>>
    },
  }
}

/**
 * Creates a delete entry point for a registered handle.
 *
 * @param handle - Table handle whose schema and relation metadata are required.
 * @param context - Resolved namespace, client, or session dependencies used by this
 *   operation.
 *
 * @returns A delete builder bound to the registered handle and client executor.
 */
function deleteFrom<THandle extends TableHandle>(
  handle: THandle,
  context: ClientQueryContext,
): DeleteBuilder<THandle, InferSelect<THandle>> {
  const { dialect, query, mapper, executor, isRegistered } = context
  context.ensureClientOpen()
  assertRegisteredHandle(handle, 'delete', isRegistered)
  return createDeleteBuilder({
    handle,
    dialect,
    query,
    executor,
    mapper,
    allowAll: false,
    returning: { kind: 'all' },
  }) as DeleteBuilder<THandle, InferSelect<THandle>>
}

/** Creates the query entry points for a database client. */
function createQueryMethods(
  context: ClientQueryContext,
): Pick<Db, 'cte' | 'with' | 'from' | 'insert' | 'update' | 'delete'> {
  const with_ = (...sources: readonly CteHandle<unknown>[]) => {
    context.ensureClientOpen()
    const query = { ...context.query }
    cteAttachments.set(query, sources)
    return {
      from: <T extends ReadSource>(source: T) => queryFrom(source, { ...context, query }),
    }
  }

  return {
    ...createCteMethods(context.executor, context.query, context.ensureClientOpen),
    with: with_,
    /** Starts a read query for a registered table handle. */
    from: <THandle extends ReadSource>(handle: THandle) => queryFrom(handle, context),
    /** Starts an insert operation for a registered table handle. */
    insert: <THandle extends TableHandle>(handle: THandle) => insertInto(handle, context),
    /** Starts an update operation for a registered table handle. */
    update: <THandle extends TableHandle>(handle: THandle) =>
      updateTable(handle, context),
    /** Starts a delete operation for a registered table handle. */
    delete: <THandle extends TableHandle>(handle: THandle) => deleteFrom(handle, context),
  }
}

export { createQueryMethods }
