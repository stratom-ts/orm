import { z } from 'zod'

import { canonical } from '@/storage/jsonFingerprint'

type Schema = z.core.SomeType
type Nested = (schema: Schema) => string[] | undefined
type Fields = [string, unknown[]][]

const NULL = JSON.stringify(['literal', null])
const UNDEFINED = JSON.stringify(['undefined'])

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

  if (!rest || rest instanceof z.ZodNever) return [JSON.stringify(['object', fields])]

  const values = nested(rest)
  return values && [JSON.stringify(['object', fields, canonical(values)])]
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
    const tag = schema.def.partial ? 'partialRecord' : 'record'
    return values && [JSON.stringify([tag, [choices, canonical(values)]])]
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

  return [JSON.stringify(['object', fields])]
}

function closedFields(outputs: string[]): Fields | undefined {
  if (outputs.length !== 1) return undefined

  // Only the two-part object encoding excludes a catchall.
  const shape = JSON.parse(outputs[0]) as [string, Fields, unknown?]
  return shape[0] === 'object' && shape.length === 2 ? shape[1] : undefined
}

function intersectionOutput(left: string[], right: string[]) {
  const a = closedFields(left)
  const b = closedFields(right)

  if (a && b) {
    const fields = [...a, ...b]
    const names = new Set(fields.map(([name]) => name))

    if (names.size === fields.length) {
      fields.sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
      return [JSON.stringify(['object', fields])]
    }
  }

  return [JSON.stringify(['intersection', [canonical(left), canonical(right)]])]
}

function collectionOutput(schema: Schema, nested: Nested) {
  // Missing array positions become null in JSON. Omitted object keys stay absent.
  const slot = (item: Schema) => {
    const values = nested(item)
    return values && !values.includes(UNDEFINED) ? canonical(values) : undefined
  }

  if (schema instanceof z.ZodArray) {
    const item = slot(schema.element)
    return item ? [JSON.stringify(['array', item])] : undefined
  }

  if (schema instanceof z.ZodTuple) {
    const items = schema.def.items.map(slot)

    if (items.includes(undefined)) return undefined
    if (!schema.def.rest) return [JSON.stringify(['tuple', items])]

    const rest = slot(schema.def.rest)
    return rest ? [JSON.stringify(['tuple', items, rest])] : undefined
  }

  if (schema instanceof z.ZodRecord && schema.def.mode !== 'loose')
    return recordOutput(schema, nested)

  return undefined
}

function primitive(schema: Schema, bypass: boolean) {
  if (schema instanceof z.ZodNull) return [NULL]

  if (schema instanceof z.ZodLiteral || schema instanceof z.ZodEnum) {
    const values = [...schema._zod.values]

    if (
      !values.every(
        (value) =>
          value === null ||
          typeof value === 'boolean' ||
          typeof value === 'string' ||
          (typeof value === 'number' && Number.isFinite(value)),
      )
    )
      return undefined

    return values.map((value) =>
      JSON.stringify(bypass && value !== null ? [typeof value] : ['literal', value]),
    )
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
): string[] | undefined {
  if (schema instanceof z.ZodPipe) return nested(schema.out)

  if (schema instanceof z.ZodDefault)
    return nested(schema.unwrap())?.filter((s) => s !== UNDEFINED)

  if (schema instanceof z.ZodPrefault) return nested(schema.unwrap())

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
): string | undefined {
  // Shared children may expand into an exponentially larger output tree.
  let remaining = 4096
  const ancestors = new Set<Schema>()
  function visit(item: Schema, bypass = false): string[] | undefined {
    if (--remaining < 0 || ancestors.size >= 128 || ancestors.has(item)) return undefined

    ancestors.add(item)
    const widened =
      bypass ||
      item instanceof z.ZodDefault ||
      (item instanceof z.ZodType &&
        item.def.checks?.some((check) => check._zod.def.check === 'overwrite') === true)

    const output = alternatives(item, (child) => visit(child, widened), widened)
    ancestors.delete(item)
    return output
  }

  const values = visit(schema, bypassesChecks)?.filter(
    (s) => s !== NULL && s !== UNDEFINED,
  )

  return values?.length ? JSON.stringify(canonical(values)) : undefined
}

export { jsonOutputFingerprint }
