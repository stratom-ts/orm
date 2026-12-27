import { z } from 'zod'

import { buildTableHandle } from '@/defineTable'
import { createTableMetadata } from '@/schemas/actions/table'
import { withColumnMetadata, zodTableColumns } from '@/schemas/zod/tableColumns'
import { zodWriteParser } from '@/schemas/zod/writeParser'
import { SchemaError } from '@/utils'

import type {
  ColumnMetadata,
  NamespaceIdentifierInput,
  NativeTableHandle,
  RelationForNamespace,
  TableOptions,
} from './index.js'

type Field =
  | z.ZodString
  | z.ZodBoolean
  | z.ZodNumber
  | z.ZodOptional
  | z.ZodNullable
  | z.ZodDefault
  | z.ZodPrefault
  | z.ZodPipe

type ColumnOptions = Pick<
  ColumnMetadata,
  | 'name'
  | 'unique'
  | 'physicalType'
  | 'comment'
  | 'databaseDefault'
  | 'generation'
  | 'readonly'
>

declare const columnMetadata: unique symbol

type Column<S extends Field, O extends ColumnOptions> = S & {
  readonly [columnMetadata]: O & { kind: 'column' }
}

/** Attach storage and write options to a fresh schema without affecting other uses. */
function column<S extends Field, const O extends ColumnOptions>(
  field: S,
  options: O,
): Column<S, O> {
  return withColumnMetadata(field, options) as Column<S, O>
}

type Shape = Record<string, Field>

type PrimaryKey<S extends Shape> = {
  [K in keyof S]: z.output<S[K]> extends string | number ? K : never
}[keyof S] &
  string

type MetadataOf<S> = S extends { readonly [columnMetadata]: infer M }
  ? M
  : S extends { unwrap(): infer I }
    ? MetadataOf<I>
    : S extends { in: infer I; out: infer O }
      ? MetadataOf<I> extends undefined
        ? MetadataOf<O>
        : MetadataOf<I>
      : undefined

type ZodColumns<S extends Shape> = {
  [K in keyof S]: {
    input: z.input<S[K]>
    output: z.output<S[K]>
    nullable: null extends z.output<S[K]> ? true : false
    optional: undefined extends z.input<S[K]> ? true : false
    metadata: MetadataOf<S[K]>
  }
}

/** Define a table from native Zod fields. Validation runs on the columns of each write. */
function defineTable<
  const Name extends string,
  S extends Shape,
  const Namespace extends readonly NamespaceIdentifierInput[] | undefined = undefined,
>(
  name: Name,
  columns: S | z.ZodObject<S>,
  options: Omit<TableOptions<S, Namespace>, 'primaryKey'> & { primaryKey: PrimaryKey<S> },
): NativeTableHandle<
  z.ZodObject<S>,
  Name,
  ZodColumns<S>,
  RelationForNamespace<Name, Namespace>
> {
  if (
    (columns as unknown) === null ||
    typeof columns !== 'object' ||
    (columns instanceof z.ZodType && !(columns instanceof z.ZodObject))
  )
    throw new SchemaError({ message: 'expected a Zod object or a shape' })

  const schema = columns instanceof z.ZodObject ? columns : z.object(columns)

  if (schema.def.checks?.length || schema.def.catchall)
    throw new SchemaError({
      message:
        'Zod tables require plain objects without object-level refinements or catchalls',
    })

  const metadata = createTableMetadata({ name, ...options })
  const fields = zodTableColumns(schema.shape, options.primaryKey)
  return buildTableHandle(
    schema,
    metadata,
    fields,
    zodWriteParser(schema.shape, fields),
  ) as NativeTableHandle<
    z.ZodObject<S>,
    Name,
    ZodColumns<S>,
    RelationForNamespace<Name, Namespace>
  >
}

export type { Field, Column, ColumnOptions }
export { column, defineTable }
