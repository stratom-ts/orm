import { z } from 'zod'

import type { ColumnMetadata } from '@/schemas'
import type { TableColumns } from '@/schemas/tableColumns'
import type { StorageFacts } from '@/storage'
import { SchemaError } from '@/utils'
import type { ColumnOptions, Field } from '@/zod'

const metadata = z.registry<ColumnMetadata>()

/** Attach storage options to a fresh schema without affecting other uses of the field. */
function withColumnMetadata<S extends Field>(field: S, options: ColumnOptions): S {
  for (const key of Object.keys(options))
    if (!['name', 'unique', 'physicalType', 'comment'].includes(key))
      throw new SchemaError({ message: 'unsupported Zod column option ' + key })
  const copy = field.clone() as S
  metadata.add(copy, { kind: 'column', ...options })
  return copy
}

// Zod's built-in length checks share this predicate. A user-supplied condition
// can skip validation, and an overwrite may change the length after validation.
const lengthGuard = z.maxLength(1)._zod.def.when

function stringConstraints(field: z.ZodString): StorageFacts['stringConstraints'] {
  for (const check of field.def.checks ?? []) {
    const { check: kind, when } = check._zod.def

    if (
      kind === 'overwrite' ||
      (['min_length', 'max_length', 'length_equals'].includes(kind) &&
        when !== lengthGuard)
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

function storageFacts(field: Field, name: string): StorageFacts {
  if (name === '__proto__')
    throw new SchemaError({ message: 'unsupported Zod column name "__proto__"' })

  if (
    !(field instanceof z.ZodString || field instanceof z.ZodBoolean) ||
    field.def.coerce
  ) {
    throw new SchemaError({
      message: `unsupported Zod column "${name}", expected a required non-coercing string or boolean`,
    })
  }

  return {
    outputState: 'known',
    outputKind: field.type,
    nullable: false,
    allowsUndefined: false,
    outputMayBeUndefined: false,
    omitOnInsert: false,
    schemaDefault: { kind: 'absent' },
    stringConstraints: field.type === 'string' ? stringConstraints(field) : {},
    stringFormats: [],
    numberConstraints: {},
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
        metadata: metadata.get(field),
        reference: undefined,
      },
    ]),
  )

  if (
    typeof primaryKey !== 'string' ||
    fields.get(primaryKey)?.facts.outputKind !== 'string'
  )
    throw new SchemaError({
      message: 'Zod primaryKey must name a declared string column',
    })

  return fields
}

export { withColumnMetadata, zodTableColumns }
