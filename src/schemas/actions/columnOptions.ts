import type { ColumnOptions } from '@/providerTypes'

import type { ColumnMetadata } from './types'

const columnOptions = {
  name: true,
  unique: true,
  physicalType: true,
  mapParam: true,
  mapResult: true,
  comment: true,
  databaseDefault: true,
  generation: true,
  readonly: true,
} satisfies Record<keyof ColumnOptions, true>

function columnMetadata<T extends Omit<ColumnMetadata, 'kind'>>(
  options: T,
): T & { kind: 'column' } {
  return { ...options, kind: 'column' }
}

export { columnMetadata, columnOptions }
