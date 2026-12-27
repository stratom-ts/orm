import { z } from 'zod'

import type { ColumnMetadata } from '@/schemas'
import type { TableColumns } from '@/schemas/tableColumns'
import type { StorageFacts } from '@/storage'
import { SchemaError } from '@/utils'
import type { ColumnOptions, Field } from '@/zod'

import type { ScalarFacts } from './scalarFacts'
import { retainScalarFacts, scalarFacts } from './scalarFacts'

// Zod merges registry entries on clones. Keep the latest annotation together.
const metadata = z.registry<{ options: ColumnMetadata }>()

/** Attach storage options to a fresh schema without affecting other uses of the field. */
function withColumnMetadata<S extends Field>(field: S, options: ColumnOptions): S {
  for (const key of Object.keys(options))
    if (
      ![
        'name',
        'unique',
        'physicalType',
        'mapParam',
        'mapResult',
        'comment',
        'databaseDefault',
        'generation',
        'readonly',
      ].includes(key)
    )
      throw new SchemaError({ message: 'unsupported Zod column option ' + key })
  const copy = field.clone() as S
  metadata.add(copy, { options: { kind: 'column', ...options } })
  return copy
}

function isWrapper(schema: z.core.SomeType) {
  return (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault
  )
}

// Metadata follows the authored column through wrappers and transformations.
function columnMetadata(schema: z.core.SomeType): ColumnMetadata | undefined {
  if (!(schema instanceof z.ZodType)) return undefined

  const own = metadata.get(schema)?.options

  if (own) return own
  if (isWrapper(schema)) return columnMetadata(schema.unwrap())

  if (schema instanceof z.ZodPipe)
    return columnMetadata(schema.in) ?? columnMetadata(schema.out)

  return undefined
}

// Reading Zod's optin flag can invoke a lazy input schema's factory.
function inputMode(
  schema: z.core.SomeType,
  name: string,
): 'optional' | 'defaulted' | undefined {
  if (schema instanceof z.ZodPipe) return inputMode(schema.in, name)

  if (isWrapper(schema)) {
    const inner = inputMode(schema.unwrap(), name)

    if (schema instanceof z.ZodDefault || schema instanceof z.ZodPrefault)
      return 'defaulted'

    return inner ?? (schema instanceof z.ZodOptional ? 'optional' : undefined)
  }

  if (schema instanceof z.ZodLazy)
    throw new SchemaError({ message: `unsupported lazy Zod input for column "${name}"` })

  return undefined
}

/** Follow validation stages in parse order. Value-changing stages discard earlier proofs. */
function storageOutput(
  schema: z.core.SomeType,
  name: string,
  previous?: ScalarFacts,
  bypass = false,
): ScalarFacts | undefined {
  const bypassesChecks =
    bypass ||
    schema instanceof z.ZodDefault ||
    (schema instanceof z.ZodType &&
      schema.def.checks?.some(
        (check) => check instanceof z.ZodURL || check._zod.def.check === 'overwrite',
      ) === true)

  if (schema instanceof z.ZodPipe) {
    const input =
      schema instanceof z.ZodCodec || bypassesChecks
        ? undefined
        : storageOutput(schema.in, name, previous)

    return storageOutput(schema.out, name, input, bypassesChecks)
  }

  if (isWrapper(schema)) {
    const input = schema instanceof z.ZodPrefault ? undefined : previous
    const facts = storageOutput(schema.unwrap(), name, input, bypassesChecks)

    if (facts && schema instanceof z.ZodNullable) facts.nullable = true

    return facts
  }

  const facts = scalarFacts(schema, name, bypassesChecks)

  if (!facts || bypassesChecks || schema instanceof z.ZodURL) return facts

  return retainScalarFacts(previous, facts)
}

function storageFacts(field: Field, name: string): StorageFacts {
  if (name === '__proto__')
    throw new SchemaError({ message: 'unsupported Zod column name "__proto__"' })

  const facts = storageOutput(field, name)

  if (!facts)
    throw new SchemaError({
      message:
        'unsupported Zod column "' + name + '", expected a non-coercing scalar output',
    })

  const mode = inputMode(field, name)
  const optional = mode !== undefined

  return {
    ...facts,
    allowsUndefined: optional,
    outputMayBeUndefined: field._zod.optout === 'optional',
    omitOnInsert: optional,
    // Reading def.defaultValue would invoke a user factory.
    schemaDefault: mode === 'defaulted' ? { kind: 'factory' } : { kind: 'absent' },
  }
}

function zodTableColumns(shape: Record<string, Field>, primaryKey: string): TableColumns {
  const fields: TableColumns = new Map(
    Object.entries(shape).map(([name, field]) => [
      name,
      {
        facts: storageFacts(field, name),
        metadata: columnMetadata(field),
        reference: undefined,
      },
    ]),
  )

  if (
    typeof primaryKey !== 'string' ||
    !['string', 'number', 'bigint'].includes(
      fields.get(primaryKey)?.facts.outputKind ?? '',
    )
  )
    throw new SchemaError({
      message: 'Zod primaryKey must name a declared string, number or bigint column',
    })

  return fields
}

export { withColumnMetadata, zodTableColumns }
