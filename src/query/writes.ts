import type {
  DeleteAst,
  Dialect,
  DialectQueryResolution,
  InsertAst,
  InsertConflictAst,
  PredicateAst,
  ReturningAst,
  UpdateAst,
} from '@/dialects'
import type {
  ColumnRef,
  InferSelect,
  InferSelectedColumns,
  Prettify,
  TableHandle,
} from '@/types'
import { InvariantError, QueryError } from '@/utils'

import { isAddition } from './arithmetic'
import { candidateKeys } from './candidateKeys'
import { markCompiledQuery, restoreResultNames } from './compiled'
import type { Executor } from './executor'
import { columnName } from './expressions'
import type { ValueMapper } from './mapping'
import { prepareWriteScope } from './preparation'
import { executeQueryOperation, takeFirstOrThrow } from './queryOperation'
import { recordQueryRelation } from './sourceRelation'
import { isExcludedRef } from './upsert'
import { buildInsertSchema, validateUpdatePatchWithStructuredValues } from './validate'
import type { WhereArguments } from './where'
import { appendWhere } from './where'
import type {
  ConflictUpdatePatch,
  DeleteBuilder,
  InsertBuilder,
  NoReturning,
  TableColumnInput,
  UpdateBuilder,
  WriteResult,
} from './writeTypes'

/** Resolves one conflict target column and rejects foreign references. */
function resolveConflictColumn<THandle extends TableHandle>(
  handle: THandle,
  entries: Record<string, unknown>,
  tableName: string,
  column: TableColumnInput<THandle>,
): string {
  const name = columnName(column)

  if (!Object.hasOwn(entries, name)) {
    throw new QueryError({
      message: `onConflict(...) on "${tableName}" references unknown column "${name}"`,
    })
  }

  if (typeof column !== 'string' && handle[name as keyof THandle] !== column) {
    throw new QueryError({
      message: `onConflict(...) on "${tableName}" references a foreign column "${name}"`,
    })
  }

  return name
}

/** Resolves and validates one candidate-key conflict target. */
function resolveConflictTarget<THandle extends TableHandle>(
  handle: THandle,
  columns: readonly TableColumnInput<THandle>[],
): string[] {
  const tableName = handle.getTableMetadata().name

  if (columns.length === 0) {
    throw new QueryError({
      message: `onConflict(...) on "${tableName}" requires at least one column`,
    })
  }

  const entries = handle.getSchema().entries as Record<string, unknown>
  const target = columns.map((column) =>
    resolveConflictColumn(handle, entries, tableName, column),
  )

  if (new Set(target).size !== target.length) {
    throw new QueryError({
      message: `onConflict(...) on "${tableName}" contains duplicate columns`,
    })
  }

  const matchesCandidateKey = candidateKeys(handle).some(
    (candidate) =>
      candidate.length === target.length &&
      candidate.every((name, index) => name === target[index]),
  )

  if (!matchesCandidateKey) {
    throw new QueryError({
      message: `onConflict(...) on "${tableName}" must exactly match an authored candidate key in column order`,
    })
  }

  return target
}

/** Validates and structures a conflict update patch in authored property order. */
function resolveConflictUpdate<THandle extends TableHandle>(
  handle: THandle,
  patch: ConflictUpdatePatch<THandle>,
): Extract<InsertConflictAst['action'], { kind: 'doUpdate' }>['set'] {
  const cleaned = validateUpdatePatchWithStructuredValues(handle, patch, isExcludedRef)
  const insertable = new Set(Object.keys(buildInsertSchema(handle).entries))

  return Object.entries(cleaned).map(([column, value]) => {
    if (!isExcludedRef(value)) {
      return { column, value: { kind: 'value' as const, value } }
    }

    const source = value.column.column
    const ownedReference =
      Object.hasOwn(handle.getSchema().entries, source) &&
      handle[source as keyof THandle] === value.column

    if (!ownedReference || !insertable.has(source)) {
      throw new QueryError({
        message: `excluded(...) on "${handle.getTableMetadata().name}" requires an insertable column from the same table handle`,
      })
    }

    return { column, value: { kind: 'excluded' as const, column: source } }
  })
}

/** Maps only bound values in a structured conflict action. */
function mapConflictParams(
  handle: TableHandle,
  mapper: ValueMapper | undefined,
  conflict: InsertConflictAst,
): InsertConflictAst {
  if (!mapper || conflict.action.kind === 'doNothing') return conflict

  return {
    ...conflict,
    action: {
      kind: 'doUpdate',
      set: conflict.action.set.map((assignment) =>
        assignment.value.kind === 'value'
          ? {
              ...assignment,
              value: {
                kind: 'value',
                value: mapper.mapParam(handle, assignment.column, assignment.value.value),
              },
            }
          : assignment,
      ),
    },
  }
}

type InsertBuilderOptions<THandle extends TableHandle> = {
  handle: THandle
  dialect: Dialect
  query?: DialectQueryResolution
  executor: Executor
  mapper?: ValueMapper
  rows: Record<string, unknown>[]
  conflict?: InsertConflictAst
  returning?: ReturningAst
}

type UpdateBuilderOptions<THandle extends TableHandle> = {
  handle: THandle
  dialect: Dialect
  query?: DialectQueryResolution
  executor: Executor
  mapper?: ValueMapper
  patch: Record<string, unknown>
  where?: PredicateAst
  allowAll: boolean
  returning?: ReturningAst
}

type DeleteBuilderOptions<THandle extends TableHandle> = {
  handle: THandle
  dialect: Dialect
  query?: DialectQueryResolution
  executor: Executor
  mapper?: ValueMapper
  where?: PredicateAst
  allowAll: boolean
  returning?: ReturningAst
}

/**
 * Resolves and validates returning column names.
 *
 * @param columns - Columns requested by a returning clause.
 */
function resolveReturningColumns(columns: readonly (ColumnRef | string)[]): string[] {
  if (columns.length === 0) {
    throw new QueryError({ message: 'returning(...) requires at least one column' })
  }

  return columns.map((c) => columnName(c))
}

/**
 * Maps write row parameters through the value mapper.
 *
 * @example
 *   mapWriteParams(handle, mapper, ['name', 'age'], [['Alice', 30]])
 *
 * @param handle - Table handle for column metadata.
 * @param mapper - Value mapper for parameter conversion.
 * @param columns - Column names corresponding to each value index.
 * @param values - Row values to map.
 *
 * @returns Mapped row values
 */
function mapWriteParams(
  handle: TableHandle,
  mapper: ValueMapper | undefined,
  columns: readonly string[],
  values: readonly (readonly unknown[])[],
): readonly (readonly unknown[])[] {
  if (!mapper) return values

  return values.map((row) =>
    row.map((value, i) => {
      const col = columns[i]
      return mapper.mapParam(handle, col, value)
    }),
  )
}

/**
 * Builds an insert AST with ordered columns and mapped row values.
 *
 * @param options - Configuration and dependencies for this operation.
 *
 * @returns An insert AST with ordered columns and mapped row values.
 */
function buildInsertAst<THandle extends TableHandle>(
  options: InsertBuilderOptions<THandle>,
): InsertAst {
  const { handle, mapper, rows, conflict, returning } = options
  const columnSet: string[] = []
  const seen = new Set<string>()
  for (const key of rows.flatMap((row) => Object.keys(row))) {
    if (!seen.has(key)) {
      seen.add(key)
      columnSet.push(key)
    }
  }

  const info = handle.getTableMetadata()
  recordQueryRelation(info.relation, handle)

  if (columnSet.length === 0) {
    throw new QueryError({
      message: `insert into "${info.name}" requires at least one column`,
    })
  }

  const rawValues = rows.map((row) =>
    columnSet.map((col) => (Object.hasOwn(row, col) ? row[col] : undefined)),
  )

  const values = mapWriteParams(handle, mapper, columnSet, rawValues)
  return {
    kind: 'insert',
    relation: info.relation,
    columns: columnSet,
    values,
    ...(conflict ? { conflict: mapConflictParams(handle, mapper, conflict) } : {}),
    ...(returning ? { returning } : {}),
  }
}

/**
 * Compiles and executes a write AST (INSERT/UPDATE/DELETE), returning rows or a write
 * result.
 *
 * @example
 *   const result = await runWrite(dialect, executor, handle, mapper, insertAst)
 *
 * @param query - Resolved query compilation and relation-member lookup operations.
 * @param executor - Database executor.
 * @param handle - Table handle for result mapping.
 * @param mapper - Optional value mapper for result conversion.
 * @param ast - Write AST node to execute.
 *
 * @returns Mapped rows when RETURNING is used, or `WriteResult` with row count
 */
async function runWrite(
  query: DialectQueryResolution,
  executor: Executor,
  handle: TableHandle,
  mapper: ValueMapper | undefined,
  ast: InsertAst | UpdateAst | DeleteAst,
): Promise<unknown[] | WriteResult> {
  const compiled = query.compile(ast)

  if (ast.returning) {
    const rows = restoreResultNames(
      compiled,
      await executeQueryOperation(ast, () => executor.execute(compiled)),
    )

    return mapper ? mapper.mapResultRows(handle, rows) : rows
  }

  const rowCount = await executeQueryOperation(ast, () => executor.run(compiled))

  if (rowCount === undefined || !Number.isSafeInteger(rowCount) || rowCount < 0) {
    throw new InvariantError(
      'Write execution requires a nonnegative safe integer affected-row count',
    )
  }

  return { rowCount }
}

/** Keep affected counts intact, even when a RETURNING row also has a rowCount field. */
function writeTerminals<Row>(
  query: DialectQueryResolution,
  executor: Executor,
  handle: TableHandle,
  mapper: ValueMapper | undefined,
  operation: 'insert' | 'update' | 'delete',
  build: () => InsertAst | UpdateAst | DeleteAst,
) {
  // RETURNING is recorded in the AST at the same transition that selects Row.
  // The executor only knows native rows and affected counts.
  async function execute<Result>(read: (rows: (Row & Prettify<Row>)[]) => Result) {
    const result = await runWrite(query, executor, handle, mapper, build())
    return (
      Array.isArray(result) ? read(result as (Row & Prettify<Row>)[]) : result
    ) as Row extends NoReturning ? WriteResult : Result
  }

  return {
    compile: () => markCompiledQuery(query.compile(build())),
    execute: () => execute((rows) => rows),
    executeTakeFirst: () => execute<Row | undefined>((rows) => rows[0]),
    executeTakeFirstOrThrow: () =>
      execute<Row>((rows) =>
        takeFirstOrThrow(rows, 'No rows returned from ' + operation),
      ),
  }
}

function createWriteFilters<Builder>(
  where: PredicateAst | undefined,
  next: (changes: { where?: PredicateAst; allowAll?: boolean }) => Builder,
) {
  return {
    where(...args: WhereArguments) {
      return next({ where: appendWhere(where, args) })
    },
    all: () => next({ allowAll: true }),
  }
}

type WriteBuilders<H extends TableHandle, Row> = {
  insert: InsertBuilder<H, Row>
  update: UpdateBuilder<H, Row>
  delete: DeleteBuilder<H, Row>
}

/** Only RETURNING changes the row type. Keep the write kind across each transition. */
function createWriteReturning<
  H extends TableHandle,
  Kind extends keyof WriteBuilders<H, unknown>,
>(
  next: <Row>(changes: {
    returning: ReturningAst | undefined
  }) => WriteBuilders<H, Row>[Kind],
) {
  return {
    returningNone: () => next<NoReturning>({ returning: undefined }),
    returningAll: () => next<InferSelect<H>>({ returning: { kind: 'all' } }),
    returning<const Columns extends readonly (ColumnRef | string)[]>(columns: Columns) {
      return next<InferSelectedColumns<H, Columns>>({
        returning: { kind: 'columns', columns: resolveReturningColumns(columns) },
      })
    },
  }
}

/**
 * Creates an insert builder for inserting rows into a table.
 *
 * @example
 *   const builder = insertBuilder({
 *     handle: User,
 *     dialect,
 *     executor,
 *     rows: [{ name: 'Alice' }],
 *     returning: { kind: 'all' },
 *   })
 *   const result = await builder.execute()
 *
 * @param options - Builder configuration including handle, dialect, executor, rows, and
 *   returning.
 *
 * @returns Insert builder with `returning`, `compile`, and `execute` methods
 */
function insertBuilder<THandle extends TableHandle, Row>(
  options: InsertBuilderOptions<THandle>,
): InsertBuilder<THandle, Row> {
  const { handle, dialect, executor, mapper, rows, returning, conflict } = options
  const captured = { handle, dialect, executor, mapper, rows, returning, conflict }

  const query = options.query ?? dialect.query.resolve([handle])

  const buildAst = () =>
    buildInsertAst({ handle, dialect, executor, mapper, rows, returning, conflict })

  return {
    onConflict(columns) {
      const target = resolveConflictTarget(handle, columns)
      return {
        doNothing: () =>
          insertBuilder({
            ...captured,
            query,
            conflict: { target, action: { kind: 'doNothing' } },
          }),
        doUpdate: (patch) =>
          insertBuilder({
            ...captured,
            query,
            conflict: {
              target,
              action: {
                kind: 'doUpdate',
                set: resolveConflictUpdate(handle, patch),
              },
            },
          }),
      }
    },
    ...createWriteReturning<THandle, 'insert'>((changes) =>
      insertBuilder({ ...captured, query, ...changes }),
    ),
    ...writeTerminals<Row>(query, executor, handle, mapper, 'insert', buildAst),
  }
}

/**
 * Builds an update AST after enforcing explicit full-table permission or a filter.
 *
 * @param options - Configuration and dependencies for this operation.
 * @param query - Resolved query compilation and relation-member lookup operations.
 *
 * @returns An update AST after enforcing explicit full-table permission or a filter.
 */
function buildUpdateAst<THandle extends TableHandle>(
  options: UpdateBuilderOptions<THandle>,
  query: DialectQueryResolution,
): UpdateAst {
  const { handle, mapper, patch, where, allowAll, returning } = options
  const info = handle.getTableMetadata()
  recordQueryRelation(info.relation, handle)

  if (where && allowAll) {
    throw new QueryError({
      message: `update on "${info.name}" cannot combine where(...) and .all()`,
    })
  }

  if (!where && !allowAll) {
    throw new QueryError({
      message: `update on "${info.name}" requires where(...) or .all()`,
    })
  }

  const set: UpdateAst['set'] = Object.entries(patch).map(([column, value]) =>
    isAddition(value)
      ? { column, addition: { source: value.column.column, delta: value.delta } }
      : { column, value: mapper ? mapper.mapParam(handle, column, value) : value },
  )

  return {
    kind: 'update',
    relation: info.relation,
    set,
    ...(where ? prepareWriteScope(query, handle, mapper, options.executor, where) : {}),
    allowAll,
    ...(returning ? { returning } : {}),
  }
}

/**
 * Creates an update builder for modifying rows in a table.
 *
 * @example
 *   const builder = updateBuilder({
 *     handle: User,
 *     dialect,
 *     executor,
 *     patch: { name: 'Bob' },
 *     where: cmp('id', 'eq', 1),
 *     allowAll: false,
 *     returning: { kind: 'all' },
 *   })
 *   const result = await builder.execute()
 *
 * @param options - Builder configuration including handle, dialect, executor, patch,
 *   where, and returning.
 *
 * @returns Update builder with `where`, `all`, `returning`, `compile`, and `execute`
 *   methods.
 */
function updateBuilder<THandle extends TableHandle, Row>(
  options: UpdateBuilderOptions<THandle>,
): UpdateBuilder<THandle, Row> {
  const { handle, dialect, executor, mapper, patch, where, allowAll, returning } = options
  const query = options.query ?? dialect.query.resolve([handle])
  const captured = {
    handle,
    dialect,
    query,
    executor,
    mapper,
    patch,
    where,
    allowAll,
    returning,
  }

  /** Builds the update AST. */
  const buildAst = () =>
    buildUpdateAst(
      { handle, dialect, executor, mapper, patch, where, allowAll, returning },
      query,
    )

  /** Creates a new builder with patched query state while preserving unchanged clauses. */
  const next = <Result = Row>(changes: Partial<UpdateBuilderOptions<THandle>>) =>
    updateBuilder<THandle, Result>({ ...captured, ...changes })

  return {
    ...createWriteFilters(where, (changes) => next(changes)),
    ...createWriteReturning<THandle, 'update'>(next),
    ...writeTerminals<Row>(query, executor, handle, mapper, 'update', buildAst),
  }
}

/**
 * Builds a delete AST after enforcing explicit full-table permission or a filter.
 *
 * @param options - Configuration and dependencies for this operation.
 * @param query - Resolved query compilation and relation-member lookup operations.
 *
 * @returns A delete AST after enforcing explicit full-table permission or a filter.
 */
function buildDeleteAst<THandle extends TableHandle>(
  options: DeleteBuilderOptions<THandle>,
  query: DialectQueryResolution,
): DeleteAst {
  const { handle, mapper, where, allowAll, returning } = options
  const info = handle.getTableMetadata()
  recordQueryRelation(info.relation, handle)

  if (where && allowAll) {
    throw new QueryError({
      message: `delete from "${info.name}" cannot combine where(...) and .all()`,
    })
  }

  if (!where && !allowAll) {
    throw new QueryError({
      message: `delete from "${info.name}" requires where(...) or .all()`,
    })
  }

  return {
    kind: 'delete',
    relation: info.relation,
    ...(where ? prepareWriteScope(query, handle, mapper, options.executor, where) : {}),
    allowAll,
    ...(returning ? { returning } : {}),
  }
}

/**
 * Creates a delete builder for removing rows from a table.
 *
 * @example
 *   const builder = deleteBuilder({
 *     handle: User,
 *     dialect,
 *     executor,
 *     where: cmp('id', 'eq', 1),
 *     allowAll: false,
 *     returning: { kind: 'all' },
 *   })
 *   const deleted = await builder.execute()
 *
 * @param options - Builder configuration including handle, dialect, executor, where, and
 *   returning.
 *
 * @returns Delete builder with `where`, `all`, `returning`, `compile`, and `execute`
 *   methods.
 */
function deleteBuilder<THandle extends TableHandle, Row>(
  options: DeleteBuilderOptions<THandle>,
): DeleteBuilder<THandle, Row> {
  const { handle, dialect, executor, mapper, where, allowAll, returning } = options
  const query = options.query ?? dialect.query.resolve([handle])
  const captured = {
    handle,
    dialect,
    query,
    executor,
    mapper,
    where,
    allowAll,
    returning,
  }

  /** Builds the delete AST. */
  const buildAst = () =>
    buildDeleteAst(
      { handle, dialect, executor, mapper, where, allowAll, returning },
      query,
    )

  /** Creates a new builder with patched query state while preserving unchanged clauses. */
  const next = <Result = Row>(changes: Partial<DeleteBuilderOptions<THandle>>) =>
    deleteBuilder<THandle, Result>({ ...captured, ...changes })

  return {
    ...createWriteFilters(where, (changes) => next(changes)),
    ...createWriteReturning<THandle, 'delete'>(next),
    ...writeTerminals<Row>(query, executor, handle, mapper, 'delete', buildAst),
  }
}

function createInsertBuilder<H extends TableHandle>(
  options: InsertBuilderOptions<H>,
): InsertBuilder<H, unknown> {
  return insertBuilder<H, unknown>(options)
}

function createUpdateBuilder<H extends TableHandle>(
  options: UpdateBuilderOptions<H>,
): UpdateBuilder<H, unknown> {
  return updateBuilder<H, unknown>(options)
}

function createDeleteBuilder<H extends TableHandle>(
  options: DeleteBuilderOptions<H>,
): DeleteBuilder<H, unknown> {
  return deleteBuilder<H, unknown>(options)
}

export { createInsertBuilder, createUpdateBuilder, createDeleteBuilder }
