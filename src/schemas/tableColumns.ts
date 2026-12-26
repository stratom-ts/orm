import type { StorageFacts } from '@/storage'
import type { AnyTable } from '@/types/tableHandle'

import type { ColumnMetadata, ReferenceMetadata } from './actions/types'

type ResolvedReference = Readonly<{
  metadata: ReferenceMetadata
  matchesDeclaration(handle: AnyTable): boolean
}>

type DeferredReference = Pick<ReferenceMetadata, 'onDelete' | 'onUpdate'> & {
  kind: 'lazy-reference'
  /** Reused declarations resolve just once per graph, even across package copies. */
  declaration: object
  resolve(): ResolvedReference
}

/** Local evidence only. A reference's effective storage belongs to its graph. */
type TableColumn = Readonly<{
  metadata: ColumnMetadata | undefined
  facts: StorageFacts
  reference: ReferenceMetadata | DeferredReference | undefined
}>

type TableColumns = ReadonlyMap<string, TableColumn>

/** Keep deferred target evaluation local to one registration or query graph. */
function createReferenceResolver(
  validate?: (source: TableColumn, target: ResolvedReference) => void,
) {
  const resolved = new Map<object, ResolvedReference>()
  return (source: TableColumn): ReferenceMetadata | undefined => {
    const { reference } = source

    if (reference?.kind !== 'lazy-reference') return reference

    let target = resolved.get(reference.declaration)

    if (!target) {
      target = reference.resolve()
      resolved.set(reference.declaration, target)
    }

    validate?.(source, target)
    return target.metadata
  }
}

export type { ResolvedReference, TableColumn, TableColumns }
export { createReferenceResolver }
