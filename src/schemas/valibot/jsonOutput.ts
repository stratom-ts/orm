import type { Fields, NestedOutput } from '@/storage/jsonFingerprint'
import {
  NULL,
  UNDEFINED,
  arrayShape,
  canonical,
  fingerprint,
  intersectionOutput,
  literalOutput,
  objectShape,
  recordShape,
  tupleShape,
} from '@/storage/jsonFingerprint'
import type { AnySchema } from '@/types/schema'

import { WRAPPER_TYPES } from './wrapperTypes'

type JsonSchema = AnySchema & {
  wrapped?: AnySchema
  pipe?: readonly { kind: string }[]
  default?: unknown
  fallback?: unknown
  entries?: Record<string, AnySchema>
  item?: AnySchema
  items?: readonly AnySchema[]
  key?: AnySchema
  value?: AnySchema
  rest?: AnySchema
  options?: readonly AnySchema[]
  literal?: unknown
}

type Nested = NestedOutput<AnySchema>

/** Proves known JSON object fields, including optional fields and typed rest values. */
function objectOutput(schema: JsonSchema, nested: Nested): string[] | undefined {
  const entries = schema.entries ?? {}
  const fields: Fields = []
  for (const key of Object.keys(entries).sort()) {
    const values = nested(entries[key])

    if (!values) return undefined

    fields.push([key, canonical(values)])
  }

  if (schema.type !== 'object_with_rest') return objectShape(fields)

  const rest = schema.rest && nested(schema.rest)
  return rest && objectShape(fields, rest)
}

function collectionOutput(schema: JsonSchema, nested: Nested) {
  if (schema.type === 'array') return arrayShape(schema.item && nested(schema.item))

  if (schema.type === 'record') {
    const keys = schema.key && nested(schema.key)
    const values = schema.value && nested(schema.value)
    return keys && values && recordShape(keys, values)
  }

  if (schema.type === 'tuple_with_rest' && !schema.rest) return undefined

  if (['tuple', 'strict_tuple', 'tuple_with_rest'].includes(schema.type))
    return tupleShape(schema.items ?? [], schema.rest, nested)

  return undefined
}

/** Keeps nested optionality and nullability while ignoring SQL column wrappers. */
function wrappedOutput(
  schema: JsonSchema,
  inner: string[] | undefined,
  column: boolean,
): string[] | undefined {
  if (!inner || column) return inner
  if (typeof schema.default === 'function') return undefined

  const result = [...inner]

  if (schema.type === 'non_optional' || schema.type === 'non_nullish')
    return result.filter(
      (value) => value !== UNDEFINED && (schema.type !== 'non_nullish' || value !== NULL),
    )

  if (schema.type === 'non_nullable') return result.filter((value) => value !== NULL)

  if (
    (schema.type === 'nullable' || schema.type === 'nullish') &&
    (schema.default === undefined || schema.default === null)
  )
    result.push(NULL)

  if (
    ['optional', 'exact_optional', 'undefinedable', 'nullish'].includes(schema.type) &&
    schema.default === undefined
  )
    result.push(UNDEFINED)

  return result
}

function pipelineOutput(pipe: NonNullable<JsonSchema['pipe']>) {
  // A later validation schema proves its parsed output. Opaque transforms
  // and fallbacks still prevent a structural proof.
  let output = pipe[0] as AnySchema
  for (const action of pipe.slice(1)) {
    if (action.kind === 'schema') output = action as AnySchema
    else if (action.kind !== 'validation' && action.kind !== 'metadata') return undefined
  }

  return output
}

/** Rejects opaque schemas and transformations without executing schema callbacks. */
function alternatives(
  input: AnySchema,
  column: boolean,
  visit: (child: AnySchema, column: boolean) => string[] | undefined,
): string[] | undefined {
  const schema = input as JsonSchema

  if (schema.fallback !== undefined) return undefined

  if (schema.pipe) {
    const output = pipelineOutput(schema.pipe)

    if (!output) return undefined

    return visit(output, column)
  }

  if (WRAPPER_TYPES.has(schema.type)) {
    const inner = schema.wrapped && visit(schema.wrapped, column)
    return wrappedOutput(schema, inner, column)
  }

  if (['string', 'number', 'boolean'].includes(schema.type))
    return [JSON.stringify([schema.type])]

  if (schema.type === 'null') return [NULL]
  if (schema.type === 'literal') return literalOutput([schema.literal])

  if (schema.type === 'picklist' || schema.type === 'enum')
    return literalOutput((input as AnySchema & { options: readonly unknown[] }).options)

  if (['union', 'variant', 'intersect'].includes(schema.type)) {
    const options = schema.options?.map((option) => visit(option, column))

    if (!options?.length || !options.every((option) => option !== undefined))
      return undefined

    return schema.type === 'intersect'
      ? options.reduce(intersectionOutput)
      : options.flat()
  }

  const nested = (child: AnySchema) => visit(child, false)

  if (['object', 'strict_object', 'object_with_rest'].includes(schema.type))
    return objectOutput(schema, nested)

  return collectionOutput(schema, nested)
}

/** Canonical non-null JSON output evidence; native schemas remain private to extraction. */
export function jsonOutputFingerprint(schema: AnySchema): string | undefined {
  return fingerprint(schema, true, alternatives)
}
