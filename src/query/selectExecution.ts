import { isTableHandle } from '@/defineTable'
import type { SelectAst } from '@/dialects'
import type { Prettify } from '@/types'
import type { AnySource } from '@/types/tableHandle'
import { QueryError } from '@/utils'

import type { CompiledQuery } from './compiled'
import { markCompiledQuery, restoreResultNames } from './compiled'
import type { CursorTerminals } from './cursor'
import { cursorTerminals, withCursorCleanupFailure } from './cursor'
import type { NestedProjection, NestedResult } from './nested'
import { prepareNestedProjection } from './nested'
import type { SelectContext, SelectState } from './preparation'
import { buildSelectQuery, prepareStatement } from './preparation'
import { prepareSelectProjection } from './projection'
import { executeQueryOperation, takeFirstOrThrow } from './queryOperation'
import { findColumn, findHandle } from './relations'

/** Each terminal prepares a fresh statement with this executor's ownership and guards. */
function compileSelect(context: SelectContext, node: SelectAst) {
  const prepared = prepareStatement(node, context.executor)
  return { prepared, compiled: context.query.compile(prepared) }
}

/** Restore names before either materializing nested keys or mapping application rows. */
async function executeSelectRows(context: SelectContext, node: SelectAst) {
  const { prepared, compiled } = compileSelect(context, node)
  const rows = restoreResultNames(
    compiled,
    await executeQueryOperation(prepared, () => context.executor.execute(compiled)),
  )

  return { prepared, rows }
}

/**
 * Mapping stays outside the executor error boundary. Cursors reuse this projection across
 * fetches.
 */
function resultMapper<Row>(context: SelectContext, prepared: SelectAst) {
  const { mapper, query } = context
  const projection = mapper ? prepareSelectProjection(prepared, query) : undefined
  // The executor returns unknown rows. The prepared projection supplies the names
  // and source conversions described by the builder's inferred result.
  return (rows: unknown[]) =>
    (mapper && projection ? projection.mapRows(mapper, rows) : rows) as (Row &
      Prettify<Row>)[]
}

/** Executes and shapes one select with identity taken from raw database values. */
async function executeNestedSelect<const T extends NestedProjection>(
  options: SelectContext & { handle: AnySource; state: SelectState },
  projection: T,
): Promise<NestedResult<T>[]> {
  const { handle, query, state } = options

  if (
    state.selection.length > 0 ||
    state.joins.some((join) => join.type === 'right') ||
    state.groupBy.length > 0 ||
    state.having ||
    state.hasCursor ||
    state.limit !== undefined ||
    state.offset !== undefined
  ) {
    throw new QueryError({
      message:
        'executeNested cannot combine with an explicit selection, right join, grouping, or row pagination',
    })
  }

  const handles = [handle, ...state.joinedHandles]

  if (!isTableHandle(handle) || handles.some((h) => !isTableHandle(h)))
    throw new QueryError({ message: 'CTEs do not support executeNested' })

  const nested = prepareNestedProjection(projection, handle, (ref) => {
    const source = findHandle(query, handles, ref.relation)

    if (!isTableHandle(source))
      throw new QueryError({ message: 'CTEs do not support executeNested' })

    return { handle: source, column: findColumn(query, source, ref.column, ref.relation) }
  })

  const { rows } = await executeSelectRows(
    options,
    buildSelectQuery({
      ...options,
      state: { ...state, selection: nested.selection },
    }),
  )

  // The materializer builds records dynamically from this exact projection.
  return nested.materialize(rows, options.mapper) as NestedResult<T>[]
}

/** Prepares once and applies the ordinary SELECT projection to each fetched batch. */
function selectCursorTerminals<Row>(context: SelectContext, build: () => SelectAst) {
  const open = async (signal?: AbortSignal, stream = false) => {
    const openCursor = stream
      ? (context.executor.openStreamCursor?.bind(context.executor) ??
        context.executor.openCursor?.bind(context.executor))
      : context.executor.openCursor?.bind(context.executor)

    if (!openCursor)
      throw new QueryError({
        message: 'Cursors require an active PostgreSQL transaction client',
      })

    const { prepared, compiled } = compileSelect(context, build())
    const mapRows = resultMapper<Row>(context, prepared)

    const cursor = await executeQueryOperation(prepared, () =>
      openCursor(compiled, signal),
    )

    return {
      assertActive: () => cursor.assertActive(),
      close: (failure?: { cause: unknown }) => cursor.close(failure),
      async fetch(count: number) {
        const rows = restoreResultNames(
          compiled,
          await executeQueryOperation(prepared, () => cursor.fetch(count)),
        )

        try {
          return mapRows(rows)
        } catch (error) {
          try {
            await cursor.close({ cause: error })
          } catch (cleanup) {
            throw withCursorCleanupFailure(error, cleanup)
          }

          throw error
        }
      },
    }
  }

  return cursorTerminals(
    (signal) => open(signal),
    (signal) => open(signal, true),
  )
}

type SelectTerminals<Row> = CursorTerminals<Row> & {
  compile(): CompiledQuery
  execute(): Promise<Prettify<Row>[]>
  executeTakeFirst(): Promise<Row | undefined>
  executeTakeFirstOrThrow(): Promise<Row>
}

function selectTerminals<Row>(
  context: SelectContext,
  build: () => SelectAst,
): SelectTerminals<Row> {
  const execute = async () => {
    const { prepared, rows } = await executeSelectRows(context, build())
    return resultMapper<Row>(context, prepared)(rows)
  }

  return {
    ...selectCursorTerminals<Row>(context, build),
    compile: () => markCompiledQuery(compileSelect(context, build()).compiled),
    execute,
    executeTakeFirst: async () => (await execute())[0],
    executeTakeFirstOrThrow: async () =>
      takeFirstOrThrow(await execute(), 'No rows returned from select'),
  }
}

export { executeNestedSelect, selectTerminals }
