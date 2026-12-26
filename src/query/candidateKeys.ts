import { tableColumns } from '@/defineTable'
import type { AnyTable } from '@/types/tableHandle'

/** Lists declared primary and unique keys in their authored column order. */
function candidateKeys(handle: AnyTable): string[][] {
  const { primaryKey, indexes } = handle.getTableMetadata()
  return [
    Array.isArray(primaryKey) ? primaryKey : [primaryKey],
    ...(indexes ?? [])
      .filter((index) => index.unique === true)
      .map((index) => index.columns),
    ...[...tableColumns(handle)]
      .filter(([, column]) => column.metadata?.unique === true)
      .map(([name]) => [name]),
  ]
}

export { candidateKeys }
