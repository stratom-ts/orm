import type { InferInput, InferOutput } from 'valibot'

import type { AnySchema } from '@/types/schema'

import type { TableSchema } from '../tableSchema'

import type { WrapperType } from './wrapperTypes'

/** Match the runtime lookup through wrappers and metadata before later checks. */
type ColumnMetaOf<S> = S extends { pipe: readonly [infer First, ...infer Actions] }
  ? ColumnAction<Actions, First>
  : S extends { kind: 'schema'; type: WrapperType; wrapped: infer Wrapped }
    ? ColumnMetaOf<Wrapped>
    : undefined

type ColumnAction<Actions extends readonly unknown[], First> = Actions extends readonly [
  ...infer Rest,
  infer Last,
]
  ? Last extends { kind: 'metadata'; metadata: infer Meta extends { kind: 'column' } }
    ? Meta
    : Last extends { kind: 'metadata'; metadata: { kind: 'reference' } }
      ? undefined
      : ColumnAction<Rest, First>
  : ColumnMetaOf<First>

/** Optional / nullish → omit-on-insert (not necessarily SQL NULL). */
type IsOptionalSchema<S> = S extends { kind: 'schema'; type: 'optional' }
  ? true
  : S extends { kind: 'schema'; type: 'exact_optional' }
    ? true
    : S extends { kind: 'schema'; type: 'nullish' }
      ? true
      : S extends {
            kind: 'schema'
            type: 'undefinedable' | 'non_optional' | 'non_nullable' | 'non_nullish'
          }
        ? false
        : S extends { kind: 'schema'; type: 'nullable'; wrapped: infer W }
          ? IsOptionalSchema<W>
          : false

type IsSqlNullablePipe<
  TItems extends readonly unknown[],
  TNullable extends boolean,
> = TItems extends readonly [infer TItem, ...infer TRest]
  ? IsSqlNullablePipe<
      TRest,
      TItem extends { kind: 'schema' }
        ? IsSqlNullableSchema<TItem>
        : TItem extends {
              kind: 'transformation'
              type:
                | 'to_number'
                | 'to_boolean'
                | 'parse_boolean'
                | 'to_date'
                | 'to_string'
                | 'trim'
                | 'trim_start'
                | 'trim_end'
                | 'to_lower_case'
                | 'to_upper_case'
                | 'normalize'
                | 'to_bigint'
            }
          ? false
          : TNullable
    >
  : TNullable

type HasSqlNullableBranch<TOptions extends readonly unknown[]> =
  TOptions extends readonly [infer TOption, ...infer TRest]
    ? IsSqlNullableSchema<TOption> extends true
      ? true
      : HasSqlNullableBranch<TRest>
    : true extends IsSqlNullableSchema<TOptions[number]>
      ? true
      : false

type EverySqlNullableBranch<TOptions extends readonly unknown[]> =
  TOptions extends readonly [infer TOption, ...infer TRest]
    ? IsSqlNullableSchema<TOption> extends true
      ? EverySqlNullableBranch<TRest>
      : false
    : false extends IsSqlNullableSchema<TOptions[number]>
      ? false
      : true

/** SQL NULL-capable after wrappers and pipeline actions in their runtime order. */
type IsSqlNullableSchema<S> = S extends { pipe: readonly [infer TFirst, ...infer TRest] }
  ? IsSqlNullablePipe<TRest, IsSqlNullableSchema<TFirst>>
  : S extends { kind: 'schema'; type: 'nullable' }
    ? true
    : S extends { kind: 'schema'; type: 'nullish' }
      ? true
      : S extends { kind: 'schema'; type: 'non_nullable' | 'non_nullish' }
        ? false
        : S extends {
              kind: 'schema'
              type: 'optional' | 'exact_optional' | 'undefinedable' | 'non_optional'
              wrapped: infer W
            }
          ? IsSqlNullableSchema<W>
          : S extends { kind: 'schema'; type: 'union' | 'variant' | 'intersect' }
            ? S extends { options: infer TOptions extends readonly unknown[] }
              ? S['type'] extends 'intersect'
                ? EverySqlNullableBranch<TOptions>
                : HasSqlNullableBranch<TOptions>
              : false
            : S extends { kind: 'schema'; type: 'null' | 'literal' }
              ? S extends AnySchema
                ? null extends InferOutput<S>
                  ? true
                  : false
                : false
              : false

/** Project native wrappers and pipelines once, before applying Stratom's row rules. */
type ValibotColumn<S extends AnySchema> = {
  input: InferInput<S>
  output: InferOutput<S>
  optional: IsOptionalSchema<S>
  nullable: IsSqlNullableSchema<S>
  metadata: ColumnMetaOf<S>
}

type ValibotColumns<S extends TableSchema> = {
  [K in keyof S['entries']]: ValibotColumn<S['entries'][K]>
}

export type { ValibotColumns }
