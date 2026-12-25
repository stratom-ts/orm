import type { RelationIdentityInput, TableMetadata, TableSchema } from '@/schemas'
import type { ValibotColumns } from '@/schemas/valibot/columnTypes'

import type { ColumnTypes, WithColumnTypes } from './columnTypes'
import type { InferSelect } from './views'

/** Runtime brand for table handles returned by `defineTable`. */
const TABLE_HANDLE = Symbol.for('stratom.TableHandle')

/** Stable typed reference to a table column (for where/select/join/orderBy). */
type ColumnRef<
  TTable extends string = string,
  TColumn extends string = string,
  TType = unknown,
  TRelation extends RelationIdentityInput = RelationIdentityInput & {
    relation: TTable
  },
> = {
  readonly relation: TRelation
  readonly column: TColumn
  readonly __type: TType
}

type SchemaNameOf<S extends TableSchema> = S extends TableSchema<infer N> ? N : string

type ColumnRefs<
  Name extends string,
  Columns extends ColumnTypes,
  R extends RelationIdentityInput,
> = {
  readonly [K in keyof Columns & string]: ColumnRef<
    Name,
    K,
    InferSelect<WithColumnTypes<Columns>>[K],
    R
  >
}

type ColumnRefsOf<
  S extends TableSchema,
  TRelation extends RelationIdentityInput = RelationIdentityInput,
> = ColumnRefs<SchemaNameOf<S>, ValibotColumns<S>, TRelation>

/** Native schema and column evidence are independent. Broad handles have no known columns. */
type TypedTable<
  Native,
  Name extends string,
  Columns extends ColumnTypes,
  R extends RelationIdentityInput,
> = {
  readonly [TABLE_HANDLE]: true
  /** Returns the native schema supplied by the table provider. */
  getSchema(): Native
  /** Returns the authored table metadata, including its relation identity. */
  getTableMetadata(): TableMetadata<Name, R>
} & (string extends keyof Columns
  ? unknown
  : WithColumnTypes<Columns> & ColumnRefs<Name, Columns, R>)

/** Valibot table handle returned by defineTable. */
type TableHandle<
  S extends TableSchema = TableSchema,
  TRelation extends RelationIdentityInput = RelationIdentityInput,
> = TypedTable<S, SchemaNameOf<S>, ValibotColumns<S>, TRelation>

/** Internal read-source interface; it does not grant physical-table authority. */
type ReadSource = {
  getSchema(): Pick<TableSchema, 'entries'>
  getTableMetadata(): Pick<TableMetadata, 'name' | 'relation'>
}

/** Shared constraints for queries that never need the provider's schema shape. */
type AnyTable = TypedTable<unknown, string, ColumnTypes, RelationIdentityInput>
type AnySource = ReadSource | AnyTable

export type { ReadSource, TypedTable, AnyTable, AnySource }

export type { ColumnRef, SchemaNameOf, ColumnRefsOf, TableHandle }
export { TABLE_HANDLE }
