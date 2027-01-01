import { z } from 'zod'

import type { ColumnMetadata } from '@/schemas'
import { columnMetadata, columnOptions } from '@/schemas/actions/columnOptions'
import type { TableColumn, TableColumns } from '@/schemas/tableColumns'
import type { StorageFacts } from '@/storage'
import { emptyOutput, retainScalarFacts } from '@/storage/compositeFacts'
import type { OutputFacts } from '@/storage/facts'
import { SchemaError } from '@/utils'
import type { ColumnOptions, Field } from '@/zod'

import { compositeFacts, structuredFacts } from './compositeFacts'
import { scalarFacts } from './scalarFacts'

// Zod merges registry entries on clones. Keep the latest annotation together.
type Annotation = {
  options?: ColumnMetadata | null
  reference?: TableColumn['reference']
}

const metadata = z.registry<Annotation>()

/** Attach storage options to a fresh schema without affecting other uses of the field. */
function withColumnMetadata<S extends Field>(field: S, options: ColumnOptions): S {
  for (const key of Object.keys(options))
    if (!Object.hasOwn(columnOptions, key))
      throw new SchemaError({ message: 'unsupported Zod column option ' + key })
  const copy = field.clone() as S
  metadata.add(copy, { options: columnMetadata(options) })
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
function annotation<K extends keyof Annotation>(
  schema: z.core.SomeType,
  key: K,
): Annotation[K] | undefined {
  if (!(schema instanceof z.ZodType)) return undefined

  const own = metadata.get(schema)?.[key]

  if (own !== undefined) return own
  if (isWrapper(schema)) return annotation(schema.unwrap(), key)

  if (schema instanceof z.ZodPipe)
    return annotation(schema.in, key) ?? annotation(schema.out, key)

  return undefined
}

/**
 * An eager reference borrows validation only. Even options inside pipes stay on the
 * target.
 */
function withReference(
  field: Field,
  reference: NonNullable<TableColumn['reference']>,
): Field {
  const copy = field.clone()
  metadata.add(
    copy,
    reference.kind === 'reference' ? { reference, options: null } : { reference },
  )

  return copy
}

function members(schema: z.ZodUnion | z.ZodIntersection) {
  return schema instanceof z.ZodUnion
    ? schema.options
    : [schema.def.left, schema.def.right]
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

  if (schema instanceof z.ZodUnion || schema instanceof z.ZodIntersection) {
    const modes = members(schema).map((child) => inputMode(child, name))

    // A successful optional branch hides all later defaults in a union.
    if (schema instanceof z.ZodUnion) return modes.find((mode) => mode !== undefined)
    if (modes.includes(undefined)) return undefined

    return modes.includes('defaulted') ? 'defaulted' : 'optional'
  }

  if (schema instanceof z.ZodLazy)
    throw new SchemaError({ message: `unsupported lazy Zod input for column "${name}"` })

  return undefined
}

// Opt-out inspection must not force lazy branches in a union or pipe.
function outputOptional(schema: z.core.SomeType): boolean {
  if (schema instanceof z.ZodPipe) return outputOptional(schema.out)
  if (schema instanceof z.ZodNullable) return outputOptional(schema.unwrap())
  if (schema instanceof z.ZodUnion) return members(schema).some(outputOptional)
  if (schema instanceof z.ZodIntersection) return members(schema).every(outputOptional)

  return schema instanceof z.ZodOptional || schema instanceof z.ZodUndefined
}

function withInput(
  field: z.core.SomeType,
  name: string,
  facts: OutputFacts,
): StorageFacts {
  const mode = inputMode(field, name)
  const optional = mode !== undefined

  return {
    ...facts,
    allowsUndefined: optional,
    outputMayBeUndefined: outputOptional(field),
    omitOnInsert: optional,
    // Reading def.defaultValue would invoke a user factory.
    schemaDefault: mode === 'defaulted' ? { kind: 'factory' } : { kind: 'absent' },
  }
}

function changesOutput(schema: z.core.SomeType) {
  return (
    schema instanceof z.ZodDefault ||
    (schema instanceof z.ZodType &&
      schema.def.checks?.some(
        (check) => check instanceof z.ZodURL || check._zod.def.check === 'overwrite',
      ) === true)
  )
}

/** Follow validation stages in parse order. Value-changing stages discard earlier proofs. */
function storageOutput(
  schema: z.core.SomeType,
  name: string,
  previous?: OutputFacts,
  bypass = false,
): OutputFacts | undefined {
  const bypassesChecks = bypass || changesOutput(schema)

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

  if (schema instanceof z.ZodUnion || schema instanceof z.ZodIntersection) {
    const branches = members(schema).map((child) => {
      const output = storageOutput(child, name, previous, bypassesChecks) ?? emptyOutput()
      return withInput(child, name, output)
    })

    return compositeFacts(schema, branches, bypassesChecks)
  }

  if (schema instanceof z.ZodTransform)
    return { ...emptyOutput(), outputState: 'unresolved' }

  const facts =
    scalarFacts(schema, name, bypassesChecks) ?? structuredFacts(schema, bypassesChecks)

  if (
    !facts ||
    facts.outputKind === 'json' ||
    bypassesChecks ||
    schema instanceof z.ZodURL
  )
    return facts

  return retainScalarFacts(previous, facts)
}

/** Bound expansion of shared branches before following the input and output paths. */
function assertBounded(field: Field, name: string) {
  let remaining = 4096
  function visit(schema: z.core.SomeType, depth: number, width: number): number {
    remaining -= width

    if (remaining < 0 || depth >= 128)
      throw new SchemaError({
        message: 'Zod column "' + name + '" exceeds the schema analysis limit',
      })

    if (isWrapper(schema)) return visit(schema.unwrap(), depth + 1, width)

    if (schema instanceof z.ZodPipe) {
      const count = visit(schema.in, depth + 1, width)
      return visit(schema.out, depth + 1, count)
    }

    if (schema instanceof z.ZodUnion || schema instanceof z.ZodIntersection)
      return members(schema).reduce(
        (sum, child) => sum + visit(child, depth + 1, width),
        0,
      )

    return schema instanceof z.ZodTransform ? 1 : width
  }

  visit(field, 0, 1)
}

function storageFacts(field: Field, name: string, declaration = field): StorageFacts {
  if (name === '__proto__')
    throw new SchemaError({ message: 'unsupported Zod column name "__proto__"' })

  assertBounded(field, name)
  const facts = storageOutput(field, name)

  // Eager references resolve storage through the graph. A local validator on a
  // deferred reference must still establish its own output contract.
  if (
    !facts ||
    (facts.outputState === 'unresolved' &&
      !annotation(declaration, 'options')?.physicalType &&
      annotation(declaration, 'reference')?.kind !== 'reference')
  )
    throw new SchemaError({
      message:
        'unsupported Zod column "' + name + '", expected a supported non-coercing output',
    })

  return withInput(field, name, facts)
}

function zodTableColumns(
  shape: Record<string, Field>,
  primaryKey: string | readonly string[],
): TableColumns {
  const fields: TableColumns = new Map(
    Object.entries(shape).map(([name, field]) => [
      name,
      {
        facts: storageFacts(field, name),
        metadata: annotation(field, 'options') ?? undefined,
        reference: annotation(field, 'reference'),
      },
    ]),
  )

  const keys = typeof primaryKey === 'string' ? [primaryKey] : primaryKey

  if (
    !Array.isArray(keys) ||
    keys.some(
      (key: string) =>
        !['string', 'number', 'bigint'].includes(fields.get(key)?.facts.outputKind ?? ''),
    )
  )
    throw new SchemaError({
      message: 'Zod primaryKey must name declared string, number or bigint columns',
    })

  return fields
}

/**
 * Borrow only a required validator. Policies embedded in pipes or unions need a local
 * schema.
 */
function referenceValidator(field: Field, name: string): Field {
  let validator = field
  while (isWrapper(validator) && !validator.def.checks?.length)
    validator = validator.unwrap() as Field

  // The original wrapper can carry the target's explicit physical type.
  const facts = storageFacts(validator, name, field)

  if (
    isWrapper(validator) ||
    facts.nullable ||
    facts.omitOnInsert ||
    facts.outputMayBeUndefined
  )
    throw new SchemaError({
      message:
        'Cannot isolate the required Zod validator for "' +
        name +
        '". Supply a local schema with reference(field, () => target, key).',
    })

  return validator
}

export { referenceValidator, withColumnMetadata, withReference, zodTableColumns }
