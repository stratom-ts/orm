import type { AnySchema } from '@/types/schema'

import { getColumnMetadata } from '../actions/column'
import {
  getLazyReferenceMetadata,
  getReferenceMetadata,
} from '../actions/referenceMetadata'
import type { TableColumn, TableColumns } from '../tableColumns'
import type { TableSchema } from '../tableSchema'

import { extractStorageFacts } from './storageFacts'

function columnReference(schema: AnySchema): TableColumn['reference'] {
  const lazy = getLazyReferenceMetadata(schema)

  if (!lazy) return getReferenceMetadata(schema)

  return {
    kind: 'lazy-reference',
    declaration: lazy,
    onDelete: lazy.onDelete,
    onUpdate: lazy.onUpdate,
    resolve() {
      const { metadata, schema: selected } = lazy.resolve()
      return {
        metadata,
        matchesDeclaration(handle) {
          const target = handle.getSchema() as Partial<TableSchema>
          return target.entries?.[metadata.target.column] === selected
        },
      }
    },
  }
}

/** Inspect the local field only when requested. Never retain graph-specific facts. */
function valibotTableColumns(schema: TableSchema): TableColumns {
  return new Map(
    Object.keys(schema.entries).map((name) => [
      name,
      {
        get metadata() {
          return getColumnMetadata(schema.entries[name])
        },
        get facts() {
          return extractStorageFacts(schema.entries[name])
        },
        get reference() {
          return columnReference(schema.entries[name])
        },
      },
    ]),
  )
}

export { valibotTableColumns }
