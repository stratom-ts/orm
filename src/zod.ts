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

type Field = z.ZodString | z.ZodBoolean
type ColumnOptions = Pick<ColumnMetadata, 'name' | 'unique' | 'physicalType' | 'comment'>

/** Attach storage options to a fresh schema without affecting other uses of the field. */
function column<S extends Field>(field: S, options: ColumnOptions): S {
  return withColumnMetadata(field, options)
}

type Shape = Record<string, Field>

type StringKey<S extends Shape> = {
  [K in keyof S]: S[K] extends z.ZodString ? K : never
}[keyof S] &
  string

type ZodColumns<S extends Shape> = {
  [K in keyof S]: {
    input: z.input<S[K]>
    output: z.output<S[K]>
    nullable: false
    optional: false
    metadata: undefined
  }
}

/** Define a table from required Zod fields. Validation runs on the columns of each write. */
function defineTable<
  const Name extends string,
  S extends Shape,
  const Namespace extends readonly NamespaceIdentifierInput[] | undefined = undefined,
>(
  name: Name,
  columns: S | z.ZodObject<S>,
  options: Omit<TableOptions<S, Namespace>, 'primaryKey'> & { primaryKey: StringKey<S> },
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
    zodWriteParser(schema.shape),
  ) as NativeTableHandle<
    z.ZodObject<S>,
    Name,
    ZodColumns<S>,
    RelationForNamespace<Name, Namespace>
  >
}

export type { Field, ColumnOptions }
export { column, defineTable }
