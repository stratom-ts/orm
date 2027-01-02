import { isTableHandle } from '@/defineTable'
import type {
  ComparisonOp,
  Dialect,
  DialectQueryResolution,
  JoinAst,
  PredicateAst,
  SelectAst,
  SelectItemAst,
  SqlExprAst,
} from '@/dialects'
import type {
  ColumnRef,
  InferSelect,
  InferSelectAllSide,
  InferSelectedColumns,
  MergeJoinStar,
  MergeSelection,
  NullableFields,
  Prettify,
  RightJoinStarResult,
  TableHandle,
  TableIdentityOf,
} from '@/types'
import type { AnySource } from '@/types/tableHandle'
import { QueryError } from '@/utils'

import type { CompiledQuery } from './compiled'
import type { CompoundSelectBuilder, SetOperations } from './compound'
import type { CursorTerminals } from './cursor'
import type { Executor } from './executor'
import type { ExpressionBuilder } from './expressions'
import { and, columnName, columnRelation, eb, toQualified } from './expressions'
import type { OrderTerm } from './keyset'
import { after, before } from './keyset'
import type { ValueMapper } from './mapping'
import type { NestedProjection, NestedResult } from './nested'
import type {
  CompoundClauses,
  SelectContext,
  SelectState,
  SetOperator,
} from './preparation'
import {
  buildCompoundQuery,
  buildSelectQuery,
  registerSelect,
  setOperands,
} from './preparation'
import { inferJoin } from './relations'
import { executeNestedSelect, selectTerminals } from './selectExecution'
import { recordQueryRelation } from './sourceRelation'
import type { WildcardProjection, projectionShape } from './subquery'
import type { InferColumnValue, WhereArguments } from './where'
import { appendWhere, mergeWhere } from './where'

type JoinOnInput = PredicateAst | ((builder: ExpressionBuilder) => PredicateAst)

/**
 * Resolves a join predicate input.
 *
 * @param on - Predicate or predicate factory.
 */
function resolveOn(on: JoinOnInput): PredicateAst {
  return typeof on === 'function' ? on(eb) : on
}

/**
 * Converts a join type, table handle, and ON expression into a JoinAst node.
 *
 * @example
 *   toJoinAst('inner', PostTable, eq(PostTable.userId, UserTable.id))
 *
 * @param type - Join type (inner, left, right).
 * @param table - Table handle to join.
 * @param on - Join ON predicate or callback.
 *
 * @returns Join AST node
 */
function toJoinAst(type: JoinAst['type'], table: AnySource, on: JoinOnInput): JoinAst {
  const info = table.getTableMetadata()
  recordQueryRelation(info.relation, table)
  return {
    type,
    relation: info.relation,
    on: resolveOn(on),
  }
}

type SelectSelectionInput =
  | readonly (ColumnRef | string)[]
  | ((
      builder: ExpressionBuilder,
    ) => readonly (
      | ColumnRef
      | string
      | { expr: SqlExprAst; alias: string }
      | SelectItemAst
    )[])

/**
 * Converts a column reference into a select item.
 *
 * @param column - Column to select.
 */
function selectionColumn(column: ColumnRef | string): SelectItemAst {
  const relation = columnRelation(column)
  return relation
    ? {
        kind: 'column',
        column: columnName(column),
        relation,
      }
    : { kind: 'column', column: columnName(column) }
}

/**
 * Normalizes and validates a select input.
 *
 * @param input - Selection list or selection factory.
 */
function normalizeSelection(input: SelectSelectionInput): SelectItemAst[] {
  let selection: SelectItemAst[]

  if (typeof input === 'function') {
    const items = input(eb)
    selection = items.map((item): SelectItemAst => {
      if (typeof item === 'string') {
        return { kind: 'column', column: item }
      }

      if ('kind' in item) {
        return item
      }

      if ('expr' in item && 'alias' in item) {
        return {
          kind: 'expr',
          expr: item.expr,
          alias: item.alias,
        }
      }

      return selectionColumn(item)
    })
  } else {
    selection = input.map((c) => selectionColumn(c))
  }

  if (selection.length === 0) {
    throw new QueryError({ message: 'select(...) requires at least one item' })
  }

  return selection
}

// ---------------------------------------------------------------------------
// Select builder
// ---------------------------------------------------------------------------

/** Retains prior join identities without changing projection or SQL join behavior. */
type JoinedSide<T> = { readonly joinedSide: TableIdentityOf<T> }
type PriorJoinedSides<N> = N extends { readonly joinedSide: infer I } ? I : never

type SelectBuilder<
  THandle extends AnySource = TableHandle,
  TResult = InferSelect<THandle>,
  HasSelection extends boolean = false,
  /** Schema-and-table identities whose selected columns are outer-join nullable. */
  TNullable = never,
  TProjection extends readonly unknown[] = HasSelection extends true
    ? []
    : WildcardProjection<InferSelect<THandle>>,
> = SetOperations<TResult, TProjection> & {
  stream: CursorTerminals<TResult>['stream']
  batches: CursorTerminals<TResult>['batches']
  withCursor: CursorTerminals<TResult>['withCursor']
  readonly [projectionShape]?: TProjection
  /**
   * Selects every column from the root or requested joined table.
   *
   * @returns A fresh select builder including all columns of the selected table.
   */
  selectAll(): SelectBuilder<
    THandle,
    MergeSelection<HasSelection, TResult, InferSelectAllSide<THandle, TNullable>>,
    true,
    TNullable,
    HasSelection extends true
      ? [...TProjection, ...WildcardProjection<InferSelect<THandle>>]
      : TProjection
  >
  /**
   * Selects every column from the root or requested joined table.
   *
   * @param handle - Table handle whose schema and relation metadata are required.
   *
   * @returns A fresh select builder including all columns of the selected table.
   */
  selectAll<TSide extends AnySource>(
    handle: TSide,
  ): SelectBuilder<
    THandle,
    MergeSelection<HasSelection, TResult, InferSelectAllSide<TSide, TNullable>>,
    true,
    TNullable,
    HasSelection extends true
      ? [...TProjection, ...WildcardProjection<InferSelect<TSide>>]
      : WildcardProjection<InferSelect<TSide>>
  >
  /**
   * Adds selected columns or expressions to the query's result shape.
   *
   * @param columns - Ordered column names, references, or observations used by this
   *   operation.
   *
   * @returns A fresh select builder with the requested columns or expressions added.
   */
  select<const TCols extends readonly (ColumnRef | string)[]>(
    columns: TCols,
  ): SelectBuilder<
    THandle,
    MergeSelection<
      HasSelection,
      TResult,
      InferSelectedColumns<THandle, TCols, TNullable>
    >,
    true,
    TNullable,
    HasSelection extends true ? [...TProjection, ...TCols] : TCols
  >
  /**
   * Adds selected columns or expressions to the query's result shape.
   *
   * @param callback - Work to run within the owned client or session scope.
   *
   * @returns A fresh select builder with the requested columns or expressions added.
   */
  select<const TItems extends readonly SelectionItem[]>(
    callback: (builder: ExpressionBuilder) => TItems,
  ): SelectBuilder<
    THandle,
    MergeSelection<
      HasSelection,
      TResult,
      InferCallbackSelection<THandle, TItems, TNullable>
    >,
    true,
    TNullable,
    HasSelection extends true ? [...TProjection, ...TItems] : TItems
  >
  /**
   * Adds a filter and combines it with any existing predicate using AND.
   *
   * @param column - Column reference or name to filter on.
   * @param op - Comparison operator (eq, neq, gt, gte, lt, lte).
   * @param value - Value to compare against the column.
   *
   * @returns A fresh builder with the combined predicate.
   */
  where<TCol extends ColumnRef | string>(
    column: TCol,
    op: ComparisonOp,
    value: InferColumnValue<TCol>,
  ): SelectBuilder<THandle, TResult, HasSelection, TNullable, TProjection>
  /** Bind each application value separately. An empty list matches no rows. */
  where<TCol extends ColumnRef | string>(
    column: TCol,
    op: 'in',
    values: readonly InferColumnValue<NoInfer<TCol>>[],
  ): SelectBuilder<THandle, TResult, HasSelection, TNullable, TProjection>
  /**
   * Adds a filter and combines it with any existing predicate using AND.
   *
   * @param predicate - Predicate or predicate factory used to filter query results.
   *
   * @returns A fresh builder with the new predicate combined with any existing filter
   *   using AND.
   */
  where(
    predicate:
      | Record<string, unknown>
      | PredicateAst
      | ((builder: ExpressionBuilder) => PredicateAst),
  ): SelectBuilder<THandle, TResult, HasSelection, TNullable, TProjection>
  /**
   * Adds an exclusive cursor boundary after the supplied values, combined with existing
   * filters.
   *
   * @param order - Sort terms matching ORDER BY, including a unique tie-breaker.
   * @param values - Application cursor values in sort-term order.
   */
  after(
    order: readonly OrderTerm[],
    values: readonly unknown[],
  ): SelectBuilder<THandle, TResult, HasSelection, TNullable, TProjection>
  /**
   * Adds an exclusive cursor boundary before the supplied values, combined with
   * existing filters.
   *
   * @param order - Sort terms matching ORDER BY, including a unique tie-breaker.
   * @param values - Application cursor values in sort-term order.
   */
  before(
    order: readonly OrderTerm[],
    values: readonly unknown[],
  ): SelectBuilder<THandle, TResult, HasSelection, TNullable, TProjection>
  /**
   * Adds an ordering clause with an ascending or descending direction.
   *
   * @param column - Column reference or authored name used to address the query member.
   * @param direction - Ascending or descending sort direction.
   * @param nulls - Explicit null placement, or the dialect default when omitted.
   *
   * @returns A fresh select builder with the requested sort clause appended.
   */
  orderBy(
    column: ColumnRef | string,
    direction?: 'asc' | 'desc',
    nulls?: 'first' | 'last',
  ): SelectBuilder<THandle, TResult, HasSelection, TNullable, TProjection>
  /**
   * Sets the maximum number of result rows.
   *
   * @param count - Row limit or offset count for the requested query operation.
   *
   * @returns A fresh select builder with the requested row limit.
   */
  limit(
    count: number,
  ): SelectBuilder<THandle, TResult, HasSelection, TNullable, TProjection>
  /**
   * Sets the number of result rows to skip.
   *
   * @param count - Number of result rows to skip before returning rows.
   *
   * @returns A fresh select builder with the requested row offset.
   */
  offset(
    count: number,
  ): SelectBuilder<THandle, TResult, HasSelection, TNullable, TProjection>
  /**
   * Adds columns to the query's grouping clause.
   *
   * @param columns - Ordered column names, references, or observations used by this
   *   operation.
   *
   * @returns A fresh select builder with the requested grouping columns.
   */
  groupBy(
    columns: readonly (ColumnRef | string)[] | ColumnRef | string,
  ): SelectBuilder<THandle, TResult, HasSelection, TNullable, TProjection>
  /**
   * Adds a predicate evaluated against grouped query results.
   *
   * @param predicate - Predicate or predicate factory used to filter query results.
   *
   * @returns A fresh select builder with the requested grouped-result predicate.
   */
  having(
    predicate: PredicateAst | ((builder: ExpressionBuilder) => PredicateAst),
  ): SelectBuilder<THandle, TResult, HasSelection, TNullable, TProjection>
  /**
   * Adds an inner join and its ON predicate to the current query.
   *
   * @param table - Table metadata or evidence used to resolve its members.
   * @param on - Explicit predicate, or omitted to infer one direct reference.
   *
   * @returns A fresh select builder with the inner join and its relation handle
   *   registered.
   */
  innerJoin<TSide extends AnySource>(
    table: TSide,
    on?: JoinOnInput,
  ): SelectBuilder<
    THandle,
    MergeJoinStar<HasSelection, TResult, InferSelect<TSide>>,
    HasSelection,
    TNullable | JoinedSide<TSide>,
    HasSelection extends true ? TProjection : readonly [unknown, unknown]
  >
  /**
   * Adds a left join and its ON predicate to the current query.
   *
   * @param table - Table metadata or evidence used to resolve its members.
   * @param on - Explicit predicate, or omitted to infer one direct reference.
   *
   * @returns A fresh select builder with the left join and its relation handle
   *   registered.
   */
  leftJoin<TSide extends AnySource>(
    table: TSide,
    on?: JoinOnInput,
  ): SelectBuilder<
    THandle,
    MergeJoinStar<
      HasSelection,
      JoinExpressionResult<
        THandle,
        TResult,
        TProjection,
        TNullable | TableIdentityOf<TSide>
      >,
      NullableFields<InferSelect<TSide>>
    >,
    HasSelection,
    TNullable | TableIdentityOf<TSide> | JoinedSide<TSide>,
    HasSelection extends true ? TProjection : readonly [unknown, unknown]
  >
  /**
   * Adds a right join and its ON predicate to the current query.
   *
   * @param table - Table metadata or evidence used to resolve its members.
   * @param on - Explicit predicate, or omitted to infer one direct reference.
   *
   * @returns A fresh select builder with the right join and its relation handle
   *   registered.
   */
  rightJoin<TSide extends AnySource>(
    table: TSide,
    on?: JoinOnInput,
  ): SelectBuilder<
    THandle,
    HasSelection extends true
      ? JoinExpressionResult<
          THandle,
          TResult,
          TProjection,
          TNullable | TableIdentityOf<THandle> | PriorJoinedSides<TNullable>
        >
      : RightJoinStarResult<THandle, TResult, TSide>,
    HasSelection,
    | TNullable
    | TableIdentityOf<THandle>
    | PriorJoinedSides<TNullable>
    | JoinedSide<TSide>,
    HasSelection extends true ? TProjection : readonly [unknown, unknown]
  >
  /**
   * Compiles the current query or command into SQL and ordered bound parameters.
   *
   * @returns Compiled SQL and bound values in emitted order.
   */
  compile(): CompiledQuery
  /**
   * Executes the compiled query through its owning session or executor.
   *
   * @returns Query result rows, or the native write result for a statement without
   *   returned rows.
   *
   * @throws {QueryError} Invalid query use or a closed client.
   * @throws {DriverError} The database, driver, or db0 rejects SQL execution.
   */
  execute(): Promise<Prettify<TResult>[]>
  /**
   * Executes one select and groups its rows by the keys in the nested projection.
   * Key values must be native strings, numbers, bigints, booleans, or byte arrays.
   *
   * @param projection - Root fields and nested relation fields to return.
   *
   * @returns One result for each root key in the query.
   */
  executeNested<const T extends NestedProjection>(
    projection: T,
  ): Promise<NestedResult<T>[]>
  /**
   * Executes the query and returns its first row, or undefined when no row exists.
   *
   * @returns The first result row, or undefined when no row exists.
   *
   * @throws {QueryError} Invalid query use or a closed client.
   * @throws {DriverError} The database, driver, or db0 rejects SQL execution.
   */
  executeTakeFirst(): Promise<TResult | undefined>
  /**
   * Executes the query and requires a result row, preserving write results without a
   * returning clause.
   *
   * @returns The first result row, or the write result when no returning clause is
   *   configured.
   *
   * @throws {QueryError} Invalid query use, a closed client, or a missing required row.
   * @throws {DriverError} The database, driver, or db0 rejects SQL execution.
   */
  executeTakeFirstOrThrow(): Promise<TResult>
}

/** Applies select state changes while preserving explicit clearing of optional clauses. */
function patchSelectState(state: SelectState, patch: Partial<SelectState>): SelectState {
  return {
    selection: patch.selection ?? state.selection,
    joins: patch.joins ?? state.joins,
    joinedHandles: patch.joinedHandles ?? state.joinedHandles,
    where: 'where' in patch ? patch.where : state.where,
    hasCursor: patch.hasCursor ?? state.hasCursor,
    orderBy: patch.orderBy ?? state.orderBy,
    limit: 'limit' in patch ? patch.limit : state.limit,
    offset: 'offset' in patch ? patch.offset : state.offset,
    groupBy: patch.groupBy ?? state.groupBy,
    having: 'having' in patch ? patch.having : state.having,
  }
}

/**
 * A join changes the inferred wildcard and nullable sides, which the runtime state
 * stores as handles. Only the join overloads know that type transition.
 */
function createSelectJoins<THandle extends AnySource>(
  handle: THandle,
  query: DialectQueryResolution,
  state: SelectState,
  next: (patch: Partial<SelectState>) => SelectBuilder<THandle>,
): Pick<SelectBuilder<THandle>, 'innerJoin' | 'leftJoin' | 'rightJoin'> {
  const join = (type: JoinAst['type'], table: AnySource, on?: JoinOnInput): JoinAst => {
    if (on !== undefined) return toJoinAst(type, table, on)

    const inferred = inferJoin(query, [handle, ...state.joinedHandles], table)
    return { ...toJoinAst(type, table, inferred.on), reference: inferred.reference }
  }

  return {
    /**
     * Appends an inner join.
     *
     * @param table - Table to join.
     * @param on - Join predicate input.
     */
    innerJoin(table, on) {
      return next({
        joins: [...state.joins, join('inner', table, on)],
        joinedHandles: [...state.joinedHandles, table],
      }) as never
    },
    /**
     * Appends a left join.
     *
     * @param table - Table to join.
     * @param on - Join predicate input.
     */
    leftJoin(table, on) {
      return next({
        joins: [...state.joins, join('left', table, on)],
        joinedHandles: [...state.joinedHandles, table],
      }) as never
    },
    /**
     * Appends a right join.
     *
     * @param table - Table to join.
     * @param on - Join predicate input.
     */
    rightJoin(table, on) {
      return next({
        joins: [...state.joins, join('right', table, on)],
        joinedHandles: [...state.joinedHandles, table],
      }) as never
    },
  }
}

/** Creates ordering and pagination clauses for a select query. */
function createSelectPagination<THandle extends AnySource>(
  state: SelectState,
  next: (patch: Partial<SelectState>) => SelectBuilder<THandle>,
): Pick<SelectBuilder<THandle>, 'orderBy' | 'limit' | 'offset'> {
  return {
    /**
     * Appends an ordering clause.
     *
     * @param column - Column to order by.
     * @param direction - Sort direction.
     */
    orderBy(column, direction: 'asc' | 'desc' = 'asc', nulls) {
      const q = toQualified(column)
      return next({
        orderBy: [
          ...state.orderBy,
          {
            column: q.column,
            ...(q.relation !== undefined ? { relation: q.relation } : {}),
            direction,
            ...(nulls === undefined ? {} : { nulls }),
          },
        ],
      })
    },
    /**
     * Sets the row limit.
     *
     * @param count - Maximum rows to return.
     */
    limit(count) {
      return next({ limit: count })
    },
    /**
     * Sets the row offset.
     *
     * @param count - Rows to skip.
     */
    offset(count) {
      return next({ offset: count })
    },
  }
}

// ---------------------------------------------------------------------------
// Root table query builder
// ---------------------------------------------------------------------------

/**
 * Fluent query builder rooted on a registered table handle.
 * Default terminal path is `select *`; use insert/update/delete for writes.
 */
type QueryBuilder<THandle extends AnySource = TableHandle> = SetOperations<
  InferSelect<THandle>,
  WildcardProjection<InferSelect<THandle>>
> & {
  stream: CursorTerminals<InferSelect<THandle>>['stream']
  batches: CursorTerminals<InferSelect<THandle>>['batches']
  withCursor: CursorTerminals<InferSelect<THandle>>['withCursor']
  readonly [projectionShape]?: WildcardProjection<InferSelect<THandle>>

  /** Compile `select * from table` (default read path). */
  compile(): CompiledQuery
  /**
   * Execute `select * from table`.
   *
   * @throws {QueryError} Invalid query use or a closed client.
   * @throws {DriverError} The database, driver, or db0 rejects SQL execution.
   */
  execute(): Promise<InferSelect<THandle>[]>
  /** Executes one select and groups its rows by the keys in the nested projection. */
  executeNested<const T extends NestedProjection>(
    projection: T,
  ): Promise<NestedResult<T>[]>
  /**
   * Executes the query and returns its first row, or undefined when no row exists.
   *
   * @returns The first result row, or undefined when no row exists.
   *
   * @throws {QueryError} Invalid query use or a closed client.
   * @throws {DriverError} The database, driver, or db0 rejects SQL execution.
   */
  executeTakeFirst(): Promise<InferSelect<THandle> | undefined>
  /**
   * Executes the query and requires a result row, preserving write results without a
   * returning clause.
   *
   * @returns The first result row, or the write result when no returning clause is
   *   configured.
   *
   * @throws {QueryError} Invalid query use, a closed client, or a missing required row.
   * @throws {DriverError} The database, driver, or db0 rejects SQL execution.
   */
  executeTakeFirstOrThrow(): Promise<InferSelect<THandle>>
  /** Explicit select-all (same as default execute path). */
  selectAll(): SelectBuilder<
    THandle,
    InferSelect<THandle>,
    true,
    never,
    WildcardProjection<InferSelect<THandle>>
  >
  /**
   * Selects every column from the root or requested joined table.
   *
   * @param handle - Table handle whose schema and relation metadata are required.
   *
   * @returns A fresh select builder including all columns of the selected table.
   */
  selectAll<TSide extends AnySource>(
    handle: TSide,
  ): SelectBuilder<
    THandle,
    InferSelect<TSide>,
    true,
    never,
    WildcardProjection<InferSelect<TSide>>
  >
  /**
   * Adds selected columns or expressions to the query's result shape.
   *
   * @param columns - Ordered column names, references, or observations used by this
   *   operation.
   *
   * @returns A fresh select builder with the requested columns or expressions added.
   */
  select<const TCols extends readonly (ColumnRef | string)[]>(
    columns: TCols,
  ): SelectBuilder<THandle, InferSelectedColumns<THandle, TCols>, true, never, TCols>
  /**
   * Adds selected columns or expressions to the query's result shape.
   *
   * @param callback - Work to run within the owned client or session scope.
   *
   * @returns A fresh select builder with the requested columns or expressions added.
   */
  select<const TItems extends readonly SelectionItem[]>(
    callback: (builder: ExpressionBuilder) => TItems,
  ): SelectBuilder<
    THandle,
    InferCallbackSelection<THandle, TItems, never>,
    true,
    never,
    TItems
  >
  /**
   * Adds an inner join and its ON predicate to the current query.
   *
   * @param table - Table metadata or evidence used to resolve its members.
   * @param on - Explicit predicate, or omitted to infer one direct reference.
   *
   * @returns A fresh select builder with the inner join and its relation handle
   *   registered.
   */
  innerJoin<TSide extends AnySource>(
    table: TSide,
    on?: JoinOnInput,
  ): SelectBuilder<
    THandle,
    InferSelect<THandle> & InferSelect<TSide>,
    false,
    JoinedSide<TSide>,
    readonly [unknown, unknown]
  >
  /**
   * Adds a left join and its ON predicate to the current query.
   *
   * @param table - Table metadata or evidence used to resolve its members.
   * @param on - Explicit predicate, or omitted to infer one direct reference.
   *
   * @returns A fresh select builder with the left join and its relation handle
   *   registered.
   */
  leftJoin<TSide extends AnySource>(
    table: TSide,
    on?: JoinOnInput,
  ): SelectBuilder<
    THandle,
    InferSelect<THandle> & NullableFields<InferSelect<TSide>>,
    false,
    TableIdentityOf<TSide> | JoinedSide<TSide>,
    readonly [unknown, unknown]
  >
  /**
   * Adds a right join and its ON predicate to the current query.
   *
   * @param table - Table metadata or evidence used to resolve its members.
   * @param on - Explicit predicate, or omitted to infer one direct reference.
   *
   * @returns A fresh select builder with the right join and its relation handle
   *   registered.
   */
  rightJoin<TSide extends AnySource>(
    table: TSide,
    on?: JoinOnInput,
  ): SelectBuilder<
    THandle,
    NullableFields<InferSelect<THandle>> & InferSelect<TSide>,
    false,
    TableIdentityOf<THandle> | JoinedSide<TSide>,
    readonly [unknown, unknown]
  >
  /**
   * Adds a filter and combines it with any existing predicate using AND.
   *
   * @param column - Column reference or name to filter on.
   * @param op - Comparison operator (eq, neq, gt, gte, lt, lte).
   * @param value - Value to compare against the column.
   *
   * @returns A fresh builder with the combined predicate.
   */
  where<TCol extends ColumnRef | string>(
    column: TCol,
    op: ComparisonOp,
    value: InferColumnValue<TCol>,
  ): SelectBuilder<THandle, InferSelect<THandle>>
  /** Bind each application value separately. An empty list matches no rows. */
  where<TCol extends ColumnRef | string>(
    column: TCol,
    op: 'in',
    values: readonly InferColumnValue<NoInfer<TCol>>[],
  ): SelectBuilder<THandle, InferSelect<THandle>>
  /**
   * Adds a filter and combines it with any existing predicate using AND.
   *
   * @param predicate - Predicate or predicate factory used to filter query results.
   *
   * @returns A fresh builder with the new predicate combined with any existing filter
   *   using AND.
   */
  where(
    predicate:
      | Record<string, unknown>
      | PredicateAst
      | ((builder: ExpressionBuilder) => PredicateAst),
  ): SelectBuilder<THandle, InferSelect<THandle>>
  /**
   * Adds an exclusive cursor boundary after the supplied values, combined with existing
   * filters.
   *
   * @param order - Sort terms matching ORDER BY, including a unique tie-breaker.
   * @param values - Application cursor values in sort-term order.
   */
  after(
    order: readonly OrderTerm[],
    values: readonly unknown[],
  ): SelectBuilder<THandle, InferSelect<THandle>>
  /**
   * Adds an exclusive cursor boundary before the supplied values, combined with
   * existing filters.
   *
   * @param order - Sort terms matching ORDER BY, including a unique tie-breaker.
   * @param values - Application cursor values in sort-term order.
   */
  before(
    order: readonly OrderTerm[],
    values: readonly unknown[],
  ): SelectBuilder<THandle, InferSelect<THandle>>
  /**
   * Adds an ordering clause with an ascending or descending direction.
   *
   * @param column - Column reference or authored name used to address the query member.
   * @param direction - Ascending or descending sort direction.
   * @param nulls - Explicit null placement, or the dialect default when omitted.
   *
   * @returns A fresh select builder with the requested sort clause appended.
   */
  orderBy(
    column: ColumnRef | string,
    direction?: 'asc' | 'desc',
    nulls?: 'first' | 'last',
  ): SelectBuilder<THandle, InferSelect<THandle>>
  /**
   * Sets the maximum number of result rows.
   *
   * @param count - Row limit or offset count for the requested query operation.
   *
   * @returns A fresh select builder with the requested row limit.
   */
  limit(count: number): SelectBuilder<THandle, InferSelect<THandle>>
  /**
   * Sets the number of result rows to skip.
   *
   * @param count - Number of result rows to skip before returning rows.
   *
   * @returns A fresh select builder with the requested row offset.
   */
  offset(count: number): SelectBuilder<THandle, InferSelect<THandle>>
  /**
   * Adds columns to the query's grouping clause.
   *
   * @param columns - Ordered column names, references, or observations used by this
   *   operation.
   *
   * @returns A fresh select builder with the requested grouping columns.
   */
  groupBy(
    columns: readonly (ColumnRef | string)[] | ColumnRef | string,
  ): SelectBuilder<THandle, InferSelect<THandle>>
  /**
   * Adds a predicate evaluated against grouped query results.
   *
   * @param predicate - Predicate or predicate factory used to filter query results.
   *
   * @returns A fresh select builder with the requested grouped-result predicate.
   */
  having(
    predicate: PredicateAst | ((builder: ExpressionBuilder) => PredicateAst),
  ): SelectBuilder<THandle, InferSelect<THandle>>
}

/** Creates an empty select-builder state. */
function emptySelectState(): SelectState {
  return {
    selection: [],
    joins: [],
    joinedHandles: [],
    orderBy: [],
    groupBy: [],
  }
}

type TableBuilderOptions<THandle extends AnySource> = {
  handle: THandle
  dialect: Dialect
  query?: DialectQueryResolution
  executor: Executor
  mapper?: ValueMapper
}

/**
 * The overloads retain literal projection tuples and callback results. Normalization
 * erases those types, so only the selection transitions assert their new shape.
 *
 * @param state - Shared mutable state that preserves progress and cleanup outcomes across
 *   calls.
 * @param next - Factory for a fresh builder with the supplied state changes.
 *
 * @returns Immutable selectAll and select operations preserving prior clauses.
 */
function createSelectSelection<THandle extends AnySource>(
  state: SelectState,
  next: (patch: Partial<SelectState>) => SelectBuilder<THandle>,
): Pick<SelectBuilder<THandle>, 'selectAll' | 'select'> {
  return {
    /**
     * Appends an all-columns selection.
     *
     * @param side - Optional joined table to select from.
     */
    selectAll(side?: AnySource) {
      const metadata = side?.getTableMetadata()
      const item: SelectItemAst = metadata
        ? {
            kind: 'all',
            relation: metadata.relation,
          }
        : { kind: 'all' }

      return next({ selection: [...state.selection, item] }) as never
    },

    /**
     * Appends selected columns or expressions.
     *
     * @param input - Selection list or selection factory.
     */
    select(input: SelectSelectionInput) {
      return next({
        selection: [...state.selection, ...normalizeSelection(input)],
      }) as never
    },
  }
}

/**
 * Adds filters while combining existing predicates with AND.
 *
 * @param state - Shared mutable state that preserves progress and cleanup outcomes across
 *   calls.
 * @param next - Factory for a fresh builder with the supplied state changes.
 *
 * @returns An immutable where operation that combines predicates using AND.
 */
function createSelectFilters<THandle extends AnySource>(
  state: SelectState,
  next: (patch: Partial<SelectState>) => SelectBuilder<THandle>,
): Pick<SelectBuilder<THandle>, 'where'> {
  return {
    where(...args: WhereArguments) {
      return next({ where: appendWhere(state.where, args) })
    },
  }
}

/** Adds cursor boundaries through the same immutable predicate state as WHERE. */
function createSelectBoundaries<THandle extends AnySource>(
  state: SelectState,
  next: (patch: Partial<SelectState>) => SelectBuilder<THandle>,
): Pick<SelectBuilder<THandle>, 'after' | 'before'> {
  return {
    /** Adds a boundary after the cursor without changing the query order. */
    after(order, values) {
      return next({
        where: mergeWhere(state.where, after(order, values)),
        hasCursor: true,
      })
    },
    /** Adds a boundary before the cursor without changing the query order. */
    before(order, values) {
      return next({
        where: mergeWhere(state.where, before(order, values)),
        hasCursor: true,
      })
    },
  }
}

/**
 * Adds grouping and HAVING clauses without mutating the current builder.
 *
 * @param state - Shared mutable state that preserves progress and cleanup outcomes across
 *   calls.
 * @param next - Factory for a fresh builder with the supplied state changes.
 *
 * @returns Immutable grouping and HAVING operations preserving prior clauses.
 */
function createSelectGrouping<THandle extends AnySource>(
  state: SelectState,
  next: (patch: Partial<SelectState>) => SelectBuilder<THandle>,
): Pick<SelectBuilder<THandle>, 'groupBy' | 'having'> {
  return {
    /**
     * Appends grouping columns.
     *
     * @param columns - Columns to group by.
     */
    groupBy(columns) {
      const list = Array.isArray(columns) ? columns : [columns]
      return next({
        groupBy: [
          ...state.groupBy,
          ...list.map((c) => toQualified(c as ColumnRef | string)),
        ],
      })
    },

    /**
     * Appends a having predicate.
     *
     * @param input - Predicate or predicate factory.
     */
    having(input: PredicateAst | ((builder: ExpressionBuilder) => PredicateAst)) {
      const pred = typeof input === 'function' ? input(eb) : input
      return next({
        having: state.having ? and(state.having, pred) : pred,
      })
    },
  }
}

type SelectionItem =
  | ColumnRef
  | string
  | { expr: SqlExprAst; alias: string }
  | SelectItemAst

type ComputedValue<H, E, N> = E extends { readonly __operand?: infer C }
  ? C extends ColumnRef
    ? InferSelectedColumns<H, readonly [C], N>[keyof InferSelectedColumns<
        H,
        readonly [C],
        N
      >] extends infer V
      ? E extends { kind: 'min' | 'max' }
        ? NonNullable<V> | null
        : E extends { kind: 'sum' }
          ? (NonNullable<V> extends bigint ? bigint : number) | null
          : E extends { kind: 'lower' | 'upper' }
            ? string | (null extends V ? null : never)
            : E extends { kind: 'length' }
              ? number | (null extends V ? null : never)
              : E extends { kind: 'date_trunc' }
                ? Date | (null extends V ? null : never)
                : unknown
      : never
    : unknown
  : unknown

/** Filter tuple slots before unioning, so wildcard unknowns do not erase expressions. */
type ComputedProjectionItems<P extends readonly unknown[]> = {
  [K in keyof P]: Extract<P[K], { alias: string; expr: { readonly __operand?: unknown } }>
}[number]

type RecomputedExpressions<H, P extends readonly unknown[], N> = {
  [I in ComputedProjectionItems<P> as I['alias']]: ComputedValue<H, I['expr'], N>
}

type JoinExpressionResult<H, R, P extends readonly unknown[], N> = Omit<
  R,
  keyof RecomputedExpressions<H, P, N>
> &
  RecomputedExpressions<H, P, N>

type InferCallbackSelection<H, I extends readonly SelectionItem[], N> = {
  [
    K in I[number] as K extends { alias: infer A extends string }
      ? A
      : K extends ColumnRef<string, infer C>
        ? C
        : K extends string
          ? K
          : K extends { kind: 'column'; column: infer C extends string }
            ? C
            : never
  ]: K extends { expr: infer E }
    ? E extends { readonly __operand?: unknown }
      ? ComputedValue<H, E, N>
      : E extends { readonly __source?: infer C extends ColumnRef }
        ? InferSelectedColumns<H, readonly [C], N>[keyof InferSelectedColumns<
            H,
            readonly [C],
            N
          >]
        : E extends { readonly __value?: infer V }
          ? V
          : unknown
    : K extends { readonly __source?: infer C extends ColumnRef }
      ? InferSelectedColumns<H, readonly [C], N>[keyof InferSelectedColumns<
          H,
          readonly [C],
          N
        >]
      : K extends ColumnRef | string
        ? InferSelectedColumns<H, readonly [K], N>[keyof InferSelectedColumns<
            H,
            readonly [K],
            N
          >]
        : unknown
}

/** Retains operand clauses while assigning subsequent clauses to the new compound. */
function createCompoundBuilder<Row, P extends readonly unknown[]>(
  setOperations: typeof createSetOperations,
  context: SelectContext,
  operator: SetOperator,
  left: SelectAst,
  right: SelectAst,
  clauses: CompoundClauses = {},
): CompoundSelectBuilder<Row, P> {
  const build = () => buildCompoundQuery(context, operator, left, right, clauses)
  const next = (patch: CompoundClauses) =>
    createCompoundBuilder<Row, P>(setOperations, context, operator, left, right, {
      ...clauses,
      ...patch,
    })

  const builder: CompoundSelectBuilder<Row, P> = {
    ...setOperations<Row, P>(build, context),
    ...selectTerminals<Row>(context, build),
    orderBy(column, direction = 'asc', nulls) {
      return next({
        orderBy: [
          ...(clauses.orderBy ?? []),
          { column, direction, ...(nulls === undefined ? {} : { nulls }) },
        ],
      })
    },
    limit: (limit) => next({ limit }),
    offset: (offset) => next({ offset }),
  }

  registerSelect(builder, context.executor, build)
  return builder
}

function createSetOperations<Row, P extends readonly unknown[]>(
  build: () => SelectAst,
  context: SelectContext,
): SetOperations<Row, P> {
  const combine = <Result>(operator: SetOperator, other: object) =>
    createCompoundBuilder<Result, P>(
      createSetOperations,
      context,
      operator,
      ...setOperands(build, other, context.executor),
    )

  return {
    union: (other) => combine('union', other),
    unionAll: (other) => combine('union all', other),
    intersect: (other) => combine('intersect', other),
    except: (other) => combine('except', other),
  }
}

function createSelectBuilder<THandle extends AnySource>(
  options: SelectContext & { handle: THandle; state: SelectState },
): SelectBuilder<THandle> {
  const { handle, query, executor, state } = options
  const build = () => buildSelectQuery(options)
  const next = (patch: Partial<SelectState>) =>
    createSelectBuilder({ ...options, state: patchSelectState(state, patch) })

  const builder: SelectBuilder<THandle> = {
    ...selectTerminals<InferSelect<THandle>>(options, build),
    ...createSetOperations<
      InferSelect<THandle>,
      WildcardProjection<InferSelect<THandle>>
    >(build, options),
    ...createSelectSelection(state, next),
    ...createSelectFilters(state, next),
    ...createSelectBoundaries(state, next),
    ...createSelectPagination(state, next),
    ...createSelectGrouping(state, next),
    ...createSelectJoins(handle, query, state, next),
    executeNested: (projection) => executeNestedSelect(options, projection),
  }

  registerSelect(builder, executor, build)
  return builder
}

/**
 * Creates an immutable read builder rooted at a registered table or CTE.
 *
 * @example
 *   const builder = createTableBuilder({ handle: User, dialect, executor, mapper })
 *   const users = await builder.execute()
 *
 * @param options - Builder configuration including handle, dialect, executor, and
 *   optional mapper.
 *
 * @returns Query builder with `selectAll`, `select`, `where`, `compile`, and `execute`
 *   methods.
 */
function createTableBuilder<THandle extends AnySource>(
  options: TableBuilderOptions<THandle>,
): QueryBuilder<THandle> {
  const { handle, dialect, executor, mapper } = options
  const query =
    options.query ?? dialect.query.resolve(isTableHandle(handle) ? [handle] : [])

  // With empty state there are no nullable sides and the output is exactly InferSelect.
  // TypeScript cannot reduce the general selectAll and Prettify types for a generic handle.
  return createSelectBuilder({
    handle,
    query,
    executor,
    mapper,
    state: emptySelectState(),
  }) as QueryBuilder<THandle>
}

export type { SelectBuilder, QueryBuilder }
export { createTableBuilder }
