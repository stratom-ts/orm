import type { RelationIdentityInput } from '@/schemas'
import type { AnySource } from '@/types/tableHandle'

const sources = new WeakMap<RelationIdentityInput, AnySource>()

/** Retains the exact table selected before SQL occurrence aliases are assigned. */
export function recordQueryRelation(
  relation: RelationIdentityInput,
  handle: AnySource,
): void {
  sources.set(relation, handle)
}

/** Reads source provenance without resolving the occurrence against another scope. */
export function queryRelationSource(
  relation: RelationIdentityInput,
): AnySource | undefined {
  return sources.get(relation)
}
