import { z } from 'zod'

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

type Schema = z.core.SomeType
type Nested = NestedOutput<Schema>

function objectOutput(schema: z.ZodObject, nested: Nested) {
  const shape = z.core.util.rawShape(schema.def)

  if (!shape || Object.getOwnPropertySymbols(shape).length) return undefined

  const fields: Fields = []
  for (const key of Object.keys(shape).sort()) {
    const child: unknown = Object.getOwnPropertyDescriptor(shape, key)?.value

    if (!(child instanceof z.ZodType)) return undefined

    const values = nested(child)

    if (!values) return undefined

    fields.push([key, canonical(values)])
  }

  const rest = schema.def.catchall

  if (!rest || rest instanceof z.ZodNever) return objectShape(fields)

  const values = nested(rest)
  return values && objectShape(fields, values)
}

/** Only exhaustive records with unchanged literal keys have a fixed object shape. */
function recordOutput(schema: z.ZodRecord, nested: Nested) {
  const keys = nested(schema.keyType)

  if (!keys || keys.includes(UNDEFINED)) return undefined

  const choices = canonical(keys)

  if (
    schema.def.partial ||
    !(schema.keyType instanceof z.ZodLiteral || schema.keyType instanceof z.ZodEnum) ||
    !choices.every((key) => Array.isArray(key) && key[0] === 'literal')
  ) {
    const values = nested(schema.valueType)
    return values && recordShape(keys, values, schema.def.partial)
  }

  const names = [...schema.keyType._zod.values].map(String).sort()
  const fields: Fields = []

  // Charge each expanded property to the traversal budget, including nested records.
  for (const name of names) {
    if (name === '__proto__') continue

    const values = nested(schema.valueType)

    if (!values) return undefined

    fields.push([name, canonical(values)])
  }

  return objectShape(fields)
}

function collectionOutput(schema: Schema, nested: Nested) {
  if (schema instanceof z.ZodArray) return arrayShape(nested(schema.element))

  if (schema instanceof z.ZodTuple)
    return tupleShape(schema.def.items, schema.def.rest ?? undefined, nested)

  if (schema instanceof z.ZodRecord && schema.def.mode !== 'loose')
    return recordOutput(schema, nested)

  return undefined
}

function primitive(schema: Schema, bypass: boolean) {
  if (schema instanceof z.ZodNull) return [NULL]

  if (schema instanceof z.ZodLiteral || schema instanceof z.ZodEnum) {
    return literalOutput([...schema._zod.values], bypass)
  }

  if (
    schema instanceof z.ZodString ||
    schema instanceof z.ZodStringFormat ||
    schema instanceof z.ZodNumber ||
    schema instanceof z.ZodBoolean
  )
    return [JSON.stringify([schema.type])]

  return undefined
}

/**
 * Only parsed output is serialized. No input samples, factories or lazy schemas are
 * evaluated.
 */
function alternatives(
  schema: Schema,
  nested: Nested,
  bypass: boolean,
  encoded: boolean,
): string[] | undefined {
  if (schema instanceof z.ZodPipe) return nested(encoded ? schema.in : schema.out)

  if (schema instanceof z.ZodDefault)
    return nested(schema.unwrap())?.filter((s) => s !== UNDEFINED)

  if (schema instanceof z.ZodPrefault || schema instanceof z.ZodReadonly)
    return nested(schema.unwrap())

  if (schema instanceof z.ZodNullable || schema instanceof z.ZodOptional) {
    const values = nested(schema.unwrap())
    return values && [...values, schema instanceof z.ZodNullable ? NULL : UNDEFINED]
  }

  if (schema instanceof z.ZodUnion) {
    const values = schema.options.map(nested)
    return values.every((value) => value !== undefined) ? values.flat() : undefined
  }

  if (schema instanceof z.ZodIntersection) {
    const left = nested(schema.def.left)
    const right = nested(schema.def.right)

    if (!left || !right) return undefined

    return intersectionOutput(left, right)
  }

  if (schema instanceof z.ZodObject) return objectOutput(schema, nested)

  return collectionOutput(schema, nested) ?? primitive(schema, bypass)
}

function jsonOutputFingerprint(
  schema: Schema,
  bypassesChecks: boolean,
  encoded: boolean,
): string | undefined {
  return fingerprint(schema, bypassesChecks, (item, bypass, visit) => {
    const widened =
      bypass ||
      item instanceof z.ZodDefault ||
      (item instanceof z.ZodType &&
        item.def.checks?.some((check) => check._zod.def.check === 'overwrite') === true)

    return alternatives(item, (child) => visit(child, widened), widened, encoded)
  })
}

export { jsonOutputFingerprint }
