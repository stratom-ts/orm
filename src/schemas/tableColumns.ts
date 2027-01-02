import type { StorageFacts } from '@/storage'
import type { AnyTable } from '@/types/tableHandle'
import { SchemaError } from '@/utils'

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

type StorageCodec = Readonly<{
  schema: object
  facts: StorageFacts
  convert(
    direction: 'encode' | 'decode',
    value: unknown,
    table: string,
    column: string,
  ): unknown
}>

/** Local evidence only. A reference's effective storage belongs to its graph. */
type TableColumn = Readonly<{
  storage?: StorageCodec | 'native'
  metadata: ColumnMetadata | undefined
  facts: StorageFacts
  reference: ReferenceMetadata | DeferredReference | undefined
}>

/** A referenced column always uses its target's selected conversion. */
function effectiveCodec(
  column: TableColumn,
  inherited?: StorageCodec,
): StorageCodec | undefined {
  const local = column.storage

  if (
    column.reference &&
    local !== undefined &&
    (local === 'native' ? inherited !== undefined : local.schema !== inherited?.schema)
  )
    throw new SchemaError({
      message: 'Reference storage codec conflicts with its target',
    })

  const codec = column.reference ? inherited : local === 'native' ? undefined : local

  if (codec && (column.metadata?.mapResult || column.metadata?.mapParam))
    throw new SchemaError({
      message: 'A storage codec cannot be combined with mapParam or mapResult',
    })

  if (
    !codec &&
    column.reference?.kind === 'lazy-reference' &&
    column.facts.outputState === 'unresolved' &&
    !column.metadata?.physicalType
  )
    throw new SchemaError({
      message:
        'A lazy reference with unresolved output needs a target storage codec or explicit physical type',
    })

  return codec
}

/** SQL nullability and omission belong to the local application field. */
function encodedFacts(
  local: StorageFacts,
  codec: StorageCodec | undefined,
): StorageFacts {
  if (!codec) return local

  return {
    ...codec.facts,
    nullable: local.nullable,
    allowsUndefined: local.allowsUndefined,
    omitOnInsert: local.omitOnInsert,
    outputMayBeUndefined: local.outputMayBeUndefined,
    schemaDefault: local.schemaDefault,
  }
}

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

export type { StorageCodec, ResolvedReference, TableColumn, TableColumns }
export { effectiveCodec, encodedFacts, createReferenceResolver }
