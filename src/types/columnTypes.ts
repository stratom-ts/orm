/** Static evidence supplied by the schema provider for each application column. */
type ColumnType = {
  input: unknown
  output: unknown
  optional: boolean
  nullable: boolean
  metadata: unknown
}

type ColumnTypes = Record<string, ColumnType>

/** Type-only carrier. No provider metadata is written to runtime handles. */
declare const columnTypes: unique symbol

type WithColumnTypes<C extends ColumnTypes> = {
  readonly [columnTypes]: C
}

export type { ColumnType, ColumnTypes, WithColumnTypes }
