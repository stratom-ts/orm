import { z } from 'zod'

import type { ColumnMetadata } from '@/schemas'
import type { TableColumns } from '@/schemas/tableColumns'
import type { StorageFacts } from '@/storage'
import { SchemaError } from '@/utils'
import type { ColumnOptions, Field } from '@/zod'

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

// Zod's built-in length checks share this predicate. A user-supplied condition
// can skip validation, and an overwrite may change the length after validation.
const lengthGuard = z.maxLength(1)._zod.def.when

function stringConstraints(field: z.ZodString): StorageFacts['stringConstraints'] {
  for (const check of field.def.checks ?? []) {
    const { check: kind, when } = check._zod.def

    if (
      ['min_length', 'max_length', 'length_equals'].includes(kind) &&
      when !== lengthGuard
    )
      return {}
  }

  const { minLength, maxLength } = field
  return {
    ...(minLength !== null && minLength > 0 && Number.isSafeInteger(minLength)
      ? { minLength }
      : {}),
    ...(maxLength !== null && maxLength > 0 && Number.isSafeInteger(maxLength)
      ? { maxLength }
      : {}),
  }
}

function numberConstraints(field: z.ZodNumber): StorageFacts['numberConstraints'] {
  if (
    !['safeint', 'int32', 'uint32'].includes(field.format ?? '') ||
    (field instanceof z.ZodNumberFormat && field._zod.def.when) ||
    field.def.checks?.some((check) => check._zod.def.when)
  )
    return {}

  const { minValue, maxValue } = field
  return {
    isInteger: true,
    isSafeInteger: true,
    ...(minValue !== null && Number.isFinite(minValue) ? { minValue } : {}),
    ...(maxValue !== null && Number.isFinite(maxValue) ? { maxValue } : {}),
  }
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

/** Only the output side determines storage. Defaults bypass their inner checks. */
function storageOutput(field: Field, name: string) {
  if (name === '__proto__')
    throw new SchemaError({ message: 'unsupported Zod column name "__proto__"' })

  let schema: z.core.SomeType = field
  let nullable = false
  let bypassesChecks = false
  while (true) {
    // An overwrite attached to an outer wrapper can also invalidate inner bounds.
    if (
      schema instanceof z.ZodType &&
      schema.def.checks?.some((check) => check._zod.def.check === 'overwrite')
    )
      bypassesChecks = true

    if (schema instanceof z.ZodPipe) {
      schema = schema.out
    } else if (isWrapper(schema)) {
      nullable ||= schema instanceof z.ZodNullable
      bypassesChecks ||= schema instanceof z.ZodDefault
      schema = schema.unwrap()
    } else break
  }

  if (
    !(
      schema instanceof z.ZodString ||
      schema instanceof z.ZodBoolean ||
      schema instanceof z.ZodNumber
    ) ||
    schema.def.coerce
  ) {
    throw new SchemaError({
      message: `unsupported Zod column "${name}", expected a non-coercing string, boolean or number output`,
    })
  }

  return { schema, nullable, bypassesChecks }
}

function storageFacts(field: Field, name: string): StorageFacts {
  const { schema, nullable, bypassesChecks } = storageOutput(field, name)
  const mode = inputMode(field, name)
  const optional = mode !== undefined

  return {
    outputState: 'known',
    outputKind: schema.type,
    nullable,
    allowsUndefined: optional,
    outputMayBeUndefined: field._zod.optout === 'optional',
    omitOnInsert: optional,
    // Reading def.defaultValue would invoke a user factory.
    schemaDefault: mode === 'defaulted' ? { kind: 'factory' } : { kind: 'absent' },
    stringConstraints:
      schema instanceof z.ZodString && !bypassesChecks ? stringConstraints(schema) : {},
    stringFormats: [],
    numberConstraints:
      schema instanceof z.ZodNumber && !bypassesChecks ? numberConstraints(schema) : {},
    bigintConstraints: {},
    jsonOutputCompatible: true,
    nullOnly: false,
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
    (fields.get(primaryKey)?.facts.outputKind !== 'string' &&
      fields.get(primaryKey)?.facts.outputKind !== 'number')
  )
    throw new SchemaError({
      message: 'Zod primaryKey must name a declared string or number column',
    })

  return fields
}

export { withColumnMetadata, zodTableColumns }
