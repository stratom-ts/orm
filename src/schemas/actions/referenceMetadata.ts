import type { AnySchema } from '@/types/schema'

import type { LazyReferenceMetadata } from './lazyReference'
import { findSchemaMetadata } from './metadata'
import type { ReferenceMetadata } from './types'

/**
 * Type guard for reference metadata (`kind: 'reference'`).
 *
 * @example
 *   if (isReferenceMetadata(meta)) console.log(meta.target)
 *
 * @param metadata - Value to check.
 *
 * @returns `true` if `metadata` is `ReferenceMetadata`
 */
function isReferenceMetadata(
  metadata: Record<string, unknown> | undefined,
): metadata is ReferenceMetadata {
  return metadata?.kind === 'reference'
}

/**
 * Reads reference metadata from a schema, unwrapping nullability wrappers first.
 *
 * @example
 *   const meta = getReferenceMetadata(PostSchema.entries.authorId)
 *   // { kind: 'reference', target: { relation: { relation: 'users' }, column: 'id' } }
 *
 * @param schema - Column schema that may include `reference()` metadata.
 *
 * @returns Reference metadata, or `undefined` if none
 */
function getReferenceMetadata(schema: AnySchema): ReferenceMetadata | undefined {
  const metadata = findSchemaMetadata<ReferenceMetadata | LazyReferenceMetadata>(schema, [
    'reference',
    'lazy-reference',
  ])

  return metadata?.kind === 'reference' ? metadata : undefined
}

/** Finds deferred intent through the same pipes and wrappers as eager references. */
function getLazyReferenceMetadata(schema: AnySchema): LazyReferenceMetadata | undefined {
  const metadata = findSchemaMetadata<ReferenceMetadata | LazyReferenceMetadata>(schema, [
    'reference',
    'lazy-reference',
  ])

  return metadata?.kind === 'lazy-reference' ? metadata : undefined
}

export { getLazyReferenceMetadata, getReferenceMetadata, isReferenceMetadata }
