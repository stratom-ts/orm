import type { ComparisonOp, PredicateAst } from '@/dialects'
import type {
  ColumnRef,
  InferInsert,
  InferSelect,
  InferSelectedColumns,
  InferUpdate,
  Prettify,
  TableHandle,
} from '@/types'

import type { UpdatePatch } from './arithmetic'
import type { CompiledQuery } from './compiled'
import type { ExpressionBuilder } from './expressions'
import type { ExcludedRef } from './upsert'
import type { InferColumnValue } from './where'

/** Result when a write runs without `returning`. */
type WriteResult = {
  rowCount: number
}

/** Keeps count-only mode distinct from returned rows with a numeric rowCount column. */
declare const noReturning: unique symbol
type NoReturning = typeof noReturning

// ---------------------------------------------------------------------------
// Insert builder
// ---------------------------------------------------------------------------

type InsertBuilder<THandle extends TableHandle = TableHandle, TResult = NoReturning> = {
  /** Selects an authored candidate key to handle insert conflicts. */
  onConflict(
    columns: readonly TableColumnInput<THandle>[],
  ): InsertConflictBuilder<THandle, TResult>
  /**
   * Creates a write builder that returns every affected row's columns.
   *
   * @returns A fresh write builder configured to return all columns of affected rows.
   */
  returningAll(): InsertBuilder<THandle, InferSelect<THandle>>
  /** Returns a fresh builder that reports the affected-row count without result rows. */
  returningNone(): InsertBuilder<THandle>
  /**
   * Creates a write builder that returns the requested columns.
   *
   * @param columns - Ordered column names, references, or observations used by this
   *   operation.
   *
   * @returns A fresh write builder configured to return the requested columns.
   */
  returning<const TCols extends readonly (ColumnRef | string)[]>(
    columns: TCols,
  ): InsertBuilder<THandle, InferSelectedColumns<THandle, TCols>>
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
  execute(): Promise<TResult extends NoReturning ? WriteResult : TResult[]>
  /**
   * Executes the query and returns its first row, or undefined when no row exists.
   *
   * @returns The first result row, or undefined when no row exists.
   *
   * @throws {QueryError} Invalid query use or a closed client.
   * @throws {DriverError} The database, driver, or db0 rejects SQL execution.
   */
  executeTakeFirst(): Promise<
    TResult extends NoReturning ? WriteResult : TResult | undefined
  >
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
  executeTakeFirstOrThrow(): Promise<TResult extends NoReturning ? WriteResult : TResult>
}

type TableColumnName<THandle extends TableHandle> = keyof InferSelect<THandle> & string

type TableColumnRef<THandle extends TableHandle> = Extract<
  THandle[TableColumnName<THandle> & keyof THandle],
  ColumnRef
>

type TableColumnInput<THandle extends TableHandle> =
  | TableColumnName<THandle>
  | TableColumnRef<THandle>

type InsertableColumnRef<THandle extends TableHandle> = Extract<
  THandle[keyof InferInsert<THandle> & keyof THandle],
  ColumnRef
>

type CompatibleExcludedRef<TColumn, TValue> =
  TColumn extends ColumnRef<string, string, infer TColumnValue>
    ? Exclude<TColumnValue, undefined> extends Exclude<TValue, undefined>
      ? ExcludedRef<TColumn>
      : never
    : never

type ConflictUpdatePatch<THandle extends TableHandle> = {
  [K in keyof InferUpdate<THandle>]?:
    | InferUpdate<THandle>[K]
    | CompatibleExcludedRef<InsertableColumnRef<THandle>, InferUpdate<THandle>[K]>
}

/** Action-only state entered after selecting an insert conflict target. */
type InsertConflictBuilder<
  THandle extends TableHandle = TableHandle,
  TResult = NoReturning,
> = {
  /** Ignores a row that conflicts with the selected candidate key. */
  doNothing(): InsertBuilder<THandle, TResult>
  /** Updates writable columns when a row conflicts with the selected candidate key. */
  doUpdate(patch: ConflictUpdatePatch<THandle>): InsertBuilder<THandle, TResult>
}

// ---------------------------------------------------------------------------
// Insert-values builder (db.insert(table).values(row))
// ---------------------------------------------------------------------------

type InsertValuesBuilder<THandle extends TableHandle = TableHandle> = {
  /**
   * Supplies insert rows for schema validation and SQL compilation.
   *
   * @param row - Current native catalog row, insert row, or result object.
   *
   * @returns An insert builder containing the validated and mapped rows.
   *
   * @throws {ValidationError} Invalid row values are rejected synchronously.
   */
  values(
    row: InferInsert<THandle> | InferInsert<THandle>[],
  ): InsertBuilder<THandle, InferSelect<THandle>>
}

// ---------------------------------------------------------------------------
// Update builder
// ---------------------------------------------------------------------------

type UpdateSetBuilder<THandle extends TableHandle = TableHandle> = {
  /**
   * Supplies the column patch for schema validation and update compilation.
   *
   * @param patch - Column updates or builder state changes applied to a fresh builder.
   *
   * @returns An update builder containing the validated and mapped column patch.
   *
   * @throws {ValidationError} Invalid literal values are rejected synchronously; deferred
   *   expressions are checked before SQL execution.
   */
  set(patch: UpdatePatch<THandle>): UpdateBuilder<THandle, InferSelect<THandle>>
}

type UpdateBuilder<THandle extends TableHandle = TableHandle, TResult = NoReturning> = {
  /**
   * Adds a filter and combines it with any existing predicate using AND.
   *
   * @param column - Authored or observed column metadata used for storage comparison.
   * @param op - SQL operator used by the fixture expression.
   * @param value - Runtime value to validate, normalize, or map.
   *
   * @returns A fresh builder with the new predicate combined with any existing filter
   *   using AND.
   */
  where<TCol extends ColumnRef | string>(
    column: TCol,
    op: ComparisonOp,
    value: InferColumnValue<TCol>,
  ): UpdateBuilder<THandle, TResult>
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
  ): UpdateBuilder<THandle, TResult>
  /** Opt into full-table update (no where). */
  all(): UpdateBuilder<THandle, TResult>
  /**
   * Creates a write builder that returns every affected row's columns.
   *
   * @returns A fresh write builder configured to return all columns of affected rows.
   */
  returningAll(): UpdateBuilder<THandle, InferSelect<THandle>>
  /** Returns a fresh builder that reports the affected-row count without result rows. */
  returningNone(): UpdateBuilder<THandle>
  /**
   * Creates a write builder that returns the requested columns.
   *
   * @param columns - Ordered column names, references, or observations used by this
   *   operation.
   *
   * @returns A fresh write builder configured to return the requested columns.
   */
  returning<const TCols extends readonly (ColumnRef | string)[]>(
    columns: TCols,
  ): UpdateBuilder<THandle, InferSelectedColumns<THandle, TCols>>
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
   * @throws {ValidationError} A deferred update expression produces an invalid value.
   */
  execute(): Promise<TResult extends NoReturning ? WriteResult : Prettify<TResult>[]>
  /**
   * Executes the query and returns its first row, or undefined when no row exists.
   *
   * @returns The first result row, or undefined when no row exists.
   *
   * @throws {QueryError} Invalid query use or a closed client.
   * @throws {DriverError} The database, driver, or db0 rejects SQL execution.
   * @throws {ValidationError} A deferred update expression produces an invalid value.
   */
  executeTakeFirst(): Promise<
    TResult extends NoReturning ? WriteResult : TResult | undefined
  >
  /**
   * Executes the query and requires a result row, preserving write results without a
   * returning clause.
   *
   * @returns The first result row, or the write result when no returning clause is
   *   configured.
   *
   * @throws {QueryError} Invalid query use, a closed client, or a missing required row.
   * @throws {DriverError} The database, driver, or db0 rejects SQL execution.
   * @throws {ValidationError} A deferred update expression produces an invalid value.
   */
  executeTakeFirstOrThrow(): Promise<TResult extends NoReturning ? WriteResult : TResult>
}

// ---------------------------------------------------------------------------
// Delete builder
// ---------------------------------------------------------------------------

type DeleteBuilder<THandle extends TableHandle = TableHandle, TResult = NoReturning> = {
  /**
   * Adds a filter and combines it with any existing predicate using AND.
   *
   * @param column - Authored or observed column metadata used for storage comparison.
   * @param op - SQL operator used by the fixture expression.
   * @param value - Runtime value to validate, normalize, or map.
   *
   * @returns A fresh builder with the new predicate combined with any existing filter
   *   using AND.
   */
  where<TCol extends ColumnRef | string>(
    column: TCol,
    op: ComparisonOp,
    value: InferColumnValue<TCol>,
  ): DeleteBuilder<THandle, TResult>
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
  ): DeleteBuilder<THandle, TResult>
  /** Opt into full-table delete (no where). */
  all(): DeleteBuilder<THandle, TResult>
  /**
   * Creates a write builder that returns every affected row's columns.
   *
   * @returns A fresh write builder configured to return all columns of affected rows.
   */
  returningAll(): DeleteBuilder<THandle, InferSelect<THandle>>
  /** Returns a fresh builder that reports the affected-row count without result rows. */
  returningNone(): DeleteBuilder<THandle>
  /**
   * Creates a write builder that returns the requested columns.
   *
   * @param columns - Ordered column names, references, or observations used by this
   *   operation.
   *
   * @returns A fresh write builder configured to return the requested columns.
   */
  returning<const TCols extends readonly (ColumnRef | string)[]>(
    columns: TCols,
  ): DeleteBuilder<THandle, InferSelectedColumns<THandle, TCols>>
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
  execute(): Promise<TResult extends NoReturning ? WriteResult : TResult[]>
  /**
   * Executes the query and returns its first row, or undefined when no row exists.
   *
   * @returns The first result row, or undefined when no row exists.
   *
   * @throws {QueryError} Invalid query use or a closed client.
   * @throws {DriverError} The database, driver, or db0 rejects SQL execution.
   */
  executeTakeFirst(): Promise<
    TResult extends NoReturning ? WriteResult : TResult | undefined
  >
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
  executeTakeFirstOrThrow(): Promise<TResult extends NoReturning ? WriteResult : TResult>
}

export type {
  NoReturning,
  ConflictUpdatePatch,
  TableColumnInput,
  WriteResult,
  InsertBuilder,
  InsertConflictBuilder,
  InsertValuesBuilder,
  UpdateSetBuilder,
  UpdateBuilder,
  DeleteBuilder,
}
