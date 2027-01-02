import { z } from 'zod'

import type { StorageCodec } from '@/schemas/tableColumns'
import type { StorageFacts } from '@/storage'
import { SchemaError, StorageCodecError } from '@/utils'

type Schema = z.core.SomeType

function objectChildren(schema: z.ZodObject): Schema[] | undefined {
  const shape = z.core.util.rawShape(schema.def)

  if (!shape) return undefined

  const children: Schema[] = []
  for (const key of Reflect.ownKeys(shape)) {
    const child: unknown = Object.getOwnPropertyDescriptor(shape, key)?.value

    if (typeof key !== 'string' || !(child instanceof z.ZodType)) return undefined

    children.push(child)
  }

  if (schema.def.catchall) children.push(schema.def.catchall)

  return children
}

const leafTypes = new Set([
  'string',
  'number',
  'bigint',
  'boolean',
  'date',
  'literal',
  'enum',
  'custom',
  'null',
  'undefined',
  'never',
  'unknown',
  'any',
])

function storageChildren(schema: Schema): readonly Schema[] | undefined {
  if (schema instanceof z.ZodPipe) return [schema.in, schema.out]
  if (schema instanceof z.ZodObject) return objectChildren(schema)
  if (schema instanceof z.ZodArray) return [schema.element]

  if (schema instanceof z.ZodTuple)
    return schema.def.rest ? [...schema.def.items, schema.def.rest] : schema.def.items

  if (schema instanceof z.ZodRecord) return [schema.keyType, schema.valueType]
  if (schema instanceof z.ZodUnion) return schema.options
  if (schema instanceof z.ZodIntersection) return [schema.def.left, schema.def.right]

  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodReadonly ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault
  )
    return [schema.unwrap()]

  return schema instanceof z.ZodType && leafTypes.has(schema.type) ? [] : undefined
}

/** Inspect concrete children without reading shape getters or resolving lazy schemas. */
function inspectStorage(field: z.ZodType) {
  const seen = new Set<Schema>()
  let codec = false
  let unsupported = false
  function visit(schema: Schema, depth: number) {
    if (seen.has(schema)) return

    if (depth >= 128 || seen.size >= 4096) {
      unsupported = true
      return
    }

    seen.add(schema)
    codec ||= schema instanceof z.ZodCodec
    const children = storageChildren(schema)

    if (children) children.forEach((child) => visit(child, depth + 1))
    else unsupported = true
  }

  visit(field, 0)
  return { codec, unsupported }
}

function storageSchema(
  field: z.ZodType,
  selection: z.ZodType | 'native' | undefined,
  name: string,
): z.ZodType | 'native' | undefined {
  if (selection === 'native') return selection

  const schema = selection ?? field
  const inspection = inspectStorage(schema)

  if (!selection && (!inspection.codec || inspection.unsupported)) return undefined

  if (inspection.unsupported)
    throw new SchemaError({
      message: `Storage schema for "${name}" must be bidirectional and inspectable. One-way transforms and lazy schemas are unsupported.`,
    })

  return schema
}

function synchronous<T>(run: () => T, context: string): T {
  try {
    return run()
  } catch (cause) {
    if (!(cause instanceof z.core.$ZodAsyncError)) throw cause

    throw new SchemaError({
      message: `Async Zod callbacks are unsupported during ${context}. Use synchronous validation and storage codecs.`,
      cause,
    })
  }
}

function createStorageCodec(schema: z.ZodType, facts: StorageFacts): StorageCodec {
  return {
    schema: schema.def,
    facts,
    convert(direction, value, table, column) {
      const result = synchronous(
        () =>
          direction === 'encode'
            ? schema.safeEncode(value, { jitless: true })
            : schema.safeDecode(value, { jitless: true }),
        `${direction} of ${table}.${column}`,
      )

      if (result.success) return result.data

      throw new StorageCodecError({
        table,
        column,
        direction,
        message: `Cannot ${direction} storage value for ${table}.${column}`,
        issues: result.error.issues,
      })
    },
  }
}

export { storageSchema, createStorageCodec, synchronous }
