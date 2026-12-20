import type { AnySchema } from '@/types/schema'

import { WRAPPER_TYPES } from './wrapperTypes'

/** Unwraps native authoring schemas, optionally descending through pipeline heads. */
export function unwrapSchema(schema: AnySchema, pipes: boolean): AnySchema {
  const node = schema as AnySchema & { wrapped?: AnySchema; pipe?: readonly AnySchema[] }

  const isWrapper = WRAPPER_TYPES.has(schema.type)

  if (isWrapper && node.wrapped) return unwrapSchema(node.wrapped, pipes)

  const first = node.pipe?.[0]

  if (first && (pipes || isWrapper)) return unwrapSchema(first, pipes)

  return schema
}
