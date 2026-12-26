import type { ColumnGeneration, TableSchema } from '@/schemas'
import type { ValibotColumns } from '@/schemas/valibot/columnTypes'

import type { ColumnType, ColumnTypes, WithColumnTypes } from './columnTypes'
import type { CteRow } from './cte'
import type { Prettify } from './prettify'
import type { ColumnRef } from './tableHandle'

type ColumnMetaOf<S extends ColumnType> = S['metadata']

type ColumnGenerationOf<S extends ColumnType> =
  ColumnMetaOf<S> extends { generation: infer G } ? Extract<G, ColumnGeneration> : never

// No metadata is represented by undefined so it survives unions. Guard never
// separately because it would otherwise satisfy every metadata condition.
type IsGeneratedAlways<S extends ColumnType> = [ColumnMetaOf<S>] extends [never]
  ? false
  : [ColumnGenerationOf<S>] extends [never]
    ? false
    : ColumnGenerationOf<S> extends { kind: 'identity'; mode: 'always' }
      ? true
      : ColumnGenerationOf<S> extends { kind: 'computed' }
        ? true
        : false

type IsGeneratedByDefault<S extends ColumnType> = [ColumnMetaOf<S>] extends [never]
  ? false
  : [ColumnGenerationOf<S>] extends [never]
    ? false
    : ColumnGenerationOf<S> extends { kind: 'identity'; mode: 'byDefault' }
      ? true
      : false

type IsReadonlyColumn<S extends ColumnType> = [ColumnMetaOf<S>] extends [never]
  ? false
  : ColumnMetaOf<S> extends { kind: 'column'; readonly: true }
    ? true
    : false

type HasDefaultValue<S extends ColumnType> = [ColumnMetaOf<S>] extends [never]
  ? false
  : ColumnMetaOf<S> extends { kind: 'column'; databaseDefault: infer D }
    ? [D] extends [never]
      ? false
      : D extends undefined
        ? false
        : true
    : false

type IsInsertOptional<S extends ColumnType> =
  IsGeneratedByDefault<S> extends true
    ? true
    : HasDefaultValue<S> extends true
      ? true
      : S['optional'] extends true
        ? true
        : false

/** A nullable SQL column can return null even if the provider replaces null on input. */
type SelectColumnValue<C extends ColumnType> =
  | Exclude<C['output'], undefined>
  | (C['nullable'] extends true ? null : never)

type SelectRow<C extends ColumnTypes> = {
  [K in keyof C]-?: SelectColumnValue<C[K]>
}

// Keep the shared keys separate so writes do not distribute over union targets.
type InsertKeys<
  C extends ColumnTypes,
  Optional extends boolean,
  Keys extends keyof C = keyof C,
> = {
  [K in Keys]-?: IsGeneratedAlways<C[K]> extends true
    ? never
    : IsInsertOptional<C[K]> extends Optional
      ? K
      : never
}[Keys]

type InsertRow<C extends ColumnTypes> = {
  [K in InsertKeys<C, false>]-?: Exclude<C[K]['input'], undefined>
} & {
  [K in InsertKeys<C, true>]?: Exclude<C[K]['input'], undefined>
}

type UpdateRow<C extends ColumnTypes, Keys extends keyof C = keyof C> = {
  [
    K in Keys as IsGeneratedAlways<C[K]> extends true
      ? never
      : IsReadonlyColumn<C[K]> extends true
        ? never
        : K
  ]?: Exclude<C[K]['input'], undefined>
}

/** Raw Valibot schemas remain valid inputs to the public row helpers. */
type InferSelectFromSchema<S extends TableSchema> = SelectRow<ValibotColumns<S>>
type InferInsertFromSchema<S extends TableSchema> = InsertRow<ValibotColumns<S>>
type InferUpdateFromSchema<S extends TableSchema> = UpdateRow<ValibotColumns<S>>

type ColumnsOf<T> =
  T extends WithColumnTypes<infer C>
    ? C
    : T extends { getSchema(): infer S extends TableSchema }
      ? ValibotColumns<S>
      : T extends TableSchema
        ? ValibotColumns<T>
        : never

/** Select row type for a table handle, CTE, or raw Valibot table schema. */
type InferSelect<T> =
  T extends CteRow<infer R>
    ? R
    : [ColumnsOf<T>] extends [never]
      ? never
      : Prettify<SelectRow<ColumnsOf<T>>>

/** Insert input type for a table handle or raw Valibot table schema. */
type InferInsert<T> = [ColumnsOf<T>] extends [never]
  ? never
  : Prettify<InsertRow<ColumnsOf<T>>>

/** Update patch type for a table handle or raw Valibot table schema. */
type InferUpdate<T> = [ColumnsOf<T>] extends [never]
  ? never
  : Prettify<UpdateRow<ColumnsOf<T>>>

/** Column name from a `ColumnRef` or string literal used in select/returning lists. */
type SelectedColumnName<C> =
  C extends ColumnRef<string, infer N extends string> ? N : C extends string ? C : never

/** Table name on a handle (`getTableMetadata().name`) when available. */
type TableNameOf<T> = T extends {
  /**
   * Returns the relation, primary-key, index, and ownership metadata attached to the
   * table.
   *
   * @returns The relation, primary-key, index, and ownership metadata attached to the
   *   table.
   */
  getTableMetadata(): { name: infer N extends string }
}
  ? N
  : never

/** Authored relation identity used to distinguish same-named relations. */
type TableIdentityOf<T> = T extends {
  /**
   * Returns the relation, primary-key, index, and ownership metadata attached to the
   * table.
   *
   * @returns The relation, primary-key, index, and ownership metadata attached to the
   *   table.
   */
  getTableMetadata(): infer TMetadata
}
  ? TMetadata extends { relation: infer TRelation }
    ? TRelation
    : never
  : never

/** Every field of `T` widened with `| null` (outer-join side). */
type NullableFields<T> = {
  [K in keyof T]: T[K] | null
}

type MaybeJoinNullable<TValue, TIdentity, TNullable> = TIdentity extends TNullable
  ? TValue | null
  : TIdentity extends { relation: infer TRelation }
    ? TRelation extends Extract<TNullable, string>
      ? TValue | null
      : TValue
    : TValue

type ColumnIdentity<C> =
  C extends ColumnRef<string, string, unknown, infer TRelation> ? TRelation : never

type SelectedColumnBaseValue<T, C> =
  C extends ColumnRef<string, infer N extends string, infer TType>
    ? T extends CteRow<unknown>
      ? Exclude<TType, undefined>
      : [TableIdentityOf<T>] extends [ColumnIdentity<C>]
        ? N extends keyof InferSelect<T>
          ? InferSelect<T>[N]
          : Exclude<TType, undefined>
        : Exclude<TType, undefined>
    : C extends string
      ? C extends keyof InferSelect<T>
        ? InferSelect<T>[C]
        : unknown
      : never

/**
 * Value type for one selected column item.
 * Same-table refs/strings use {@link InferSelect}; cross-table `ColumnRef`s use
 * the ref's effective read value. Outer-join
 * nullable tables widen the value with `| null`.
 */
type SelectedColumnValue<T, C, TNullable = never> = C extends ColumnRef
  ? MaybeJoinNullable<SelectedColumnBaseValue<T, C>, ColumnIdentity<C>, TNullable>
  : C extends string
    ? MaybeJoinNullable<SelectedColumnBaseValue<T, C>, TableIdentityOf<T>, TNullable>
    : never

/**
 * Row type for a column-list `select` / `returning`: only the selected keys,
 * each required. Same-table columns match {@link InferSelect}; cross-table
 * `ColumnRef`s resolve from the ref; bare string names unknown on `T` stay
 * `unknown`. Pass `TNullable` (table-identity union) for outer-join sides.
 */
type InferSelectedColumns<
  T,
  TCols extends readonly (ColumnRef | string)[],
  TNullable = never,
> = {
  [K in SelectedColumnName<TCols[number]>]-?: SelectedColumnValue<
    T,
    Extract<TCols[number], ColumnRef<string, K> | K>,
    TNullable
  >
}

/** `selectAll(side)` row fragment, nullable when that side is outer-joined. */
type InferSelectAllSide<TSide, TNullable = never> =
  TableIdentityOf<TSide> extends TNullable
    ? NullableFields<InferSelect<TSide>>
    : InferSelect<TSide>

/** Merge an additional selection into `TResult` once an explicit select exists. */
type MergeSelection<
  HasSelection extends boolean,
  TResult,
  TNew,
> = HasSelection extends true ? TResult & TNew : TNew

/**
 * Implicit `select *` after a join includes the joined table's columns.
 * Once the consumer has narrowed with `.select` / `.selectAll`, joins only
 * affect row filtering / nullability tracking — not the projection type.
 */
type MergeJoinStar<
  HasSelection extends boolean,
  TResult,
  TSideRow,
> = HasSelection extends true ? TResult : TResult & TSideRow

/**
 * Right join with implicit `*`: root columns become nullable, the joined side
 * is added, and any previously merged non-root fields are preserved.
 */
type RightJoinStarResult<THandle, TResult, TSide> = NullableFields<InferSelect<THandle>> &
  Omit<TResult, keyof InferSelect<THandle>> &
  InferSelect<TSide>

export type {
  InferSelectFromSchema,
  InferInsertFromSchema,
  InferUpdateFromSchema,
  InferSelect,
  InferInsert,
  InferUpdate,
  TableNameOf,
  TableIdentityOf,
  NullableFields,
  InferSelectedColumns,
  InferSelectAllSide,
  MergeSelection,
  MergeJoinStar,
  RightJoinStarResult,
}
