import { tableColumns } from '@/defineTable'
import type {
  Dialect,
  DialectQueryResolution,
  DialectValueMappingContext,
} from '@/dialects'
import { productionDialects } from '@/dialects/resolve'
import type { ColumnMetadata, ReferenceMetadata, RelationIdentityInput } from '@/schemas'
import type { StorageCodec } from '@/schemas/tableColumns'
import {
  createReferenceResolver,
  effectiveCodec,
  encodedFacts,
} from '@/schemas/tableColumns'
import type { StorageFacts } from '@/storage'
import type { AnyTable } from '@/types/tableHandle'
import { QueryError, SchemaError, StorageCodecError, isErrorTag } from '@/utils'

import { assertJsonParameter } from './jsonParameter'
import type { ResultContract, ResultValue } from './result'

type ColumnContext = DialectValueMappingContext & { codec?: StorageCodec }
type ColumnValueMapping = { dataType: string; context: ColumnContext }
type MappingContexts = WeakMap<AnyTable, Record<string, ColumnContext>>

/** CreateDatabase-level value mapping overrides. */
type ValueMapConfig = {
  /**
   * Maps a database result value into its declared JavaScript representation.
   *
   * @param dataType - Physical SQL type used for validation, comparison, or value
   *   mapping.
   * @param value - Runtime value to validate, normalize, or map.
   *
   * @returns The mapped result value, or the unchanged value when no mapper applies.
   */
  mapResultValue?(dataType: string, value: unknown): unknown
  /**
   * Maps a JavaScript value into the selected physical SQL type's parameter
   * representation.
   *
   * @param dataType - Physical SQL type used for validation, comparison, or value
   *   mapping.
   * @param value - Runtime value to validate, normalize, or map.
   *
   * @returns The SQL parameter representation produced by this mapping override.
   */
  mapParamValue?(dataType: string, value: unknown): unknown
}

type ValueMapper = {
  resultContract(value: ResultValue): ResultContract
  assertComparable(left: ResultValue, right: ResultValue): void

  /** Proves native numeric storage and standard mappings for an update operand. */
  numericAssignmentType(handle: AnyTable, column: string): 'integer' | 'float'

  /** SQL data type per column name for a table. */
  columnTypes(handle: AnyTable): Record<string, string>
  /**
   * Maps a column parameter using column, client, then dialect overrides.
   *
   * @param handle - Table handle whose schema and relation metadata are required.
   * @param column - Authored column spelling to resolve, map, or compile.
   * @param value - Runtime value to validate, normalize, or map.
   *
   * @returns The value mapped by the first applicable override, or the unchanged value.
   */
  mapParam(handle: AnyTable, column: string, value: unknown): unknown
  /**
   * Maps a database result value into its declared JavaScript representation.
   *
   * @param handle - Table handle whose schema and relation metadata are required.
   * @param column - Authored column spelling to resolve, map, or compile.
   * @param value - Runtime value to validate, normalize, or map.
   *
   * @returns The mapped result value, or the unchanged value when no mapper applies.
   */
  mapResultValue(handle: AnyTable, column: string, value: unknown): unknown
  /**
   * Maps recognized result-column values while preserving the row's other fields.
   *
   * @param handle - Table handle whose schema and relation metadata are required.
   * @param row - Current native catalog row, insert row, or result object.
   *
   * @returns Recognized result-column values while preserving the row's other fields.
   */
  mapResultRow(handle: AnyTable, row: Record<string, unknown>): Record<string, unknown>
  /**
   * Maps result objects while preserving result values that are not objects.
   *
   * @param handle - Table handle whose schema and relation metadata are required.
   * @param rows - Ordered native observations or result rows to process.
   *
   * @returns Result objects while preserving result values that are not objects.
   */
  mapResultRows(handle: AnyTable, rows: unknown[]): unknown[]
}

/**
 * Formats an authored relation for diagnostics.
 *
 * @param relation - Authored relation intent.
 */
function formatRelationInput(relation: RelationIdentityInput): string {
  const segments =
    relation.namespace?.map(
      ({ role, spelling }) => `${role}:${JSON.stringify(spelling)}`,
    ) ?? []

  segments.push(`relation:${JSON.stringify(relation.relation)}`)
  return `[${segments.join(', ')}]`
}

/**
 * Resolves the one registered handle matched by the selected query member.
 *
 * @param query - Resolved query compilation and relation-member lookup operations.
 * @param relation - Authored relation intent.
 *
 * @returns The uniquely matched referenced handle; absent or ambiguous matches throw.
 */
function resolveReferencedHandle(
  query: DialectQueryResolution,
  relation: RelationIdentityInput,
): AnyTable {
  const matches = query.findRelationMatches(relation)

  if (matches.length === 1) return matches[0]

  if (matches.length === 0) {
    throw new SchemaError({
      message: `Reference target ${formatRelationInput(relation)} is not registered`,
    })
  }

  throw new SchemaError({
    message: `Reference target ${formatRelationInput(relation)} is ambiguous`,
  })
}

/**
 * Resolves one column name on a registered handle under selected query semantics.
 *
 * @param query - Resolved query compilation and relation-member lookup operations.
 * @param handle - Handle whose members are being addressed.
 * @param columnName - Authored column spelling to resolve.
 * @param relation - Optional authored relation for diagnostics.
 *
 * @returns One column name on a registered handle under selected query semantics.
 */
function resolveColumnName(
  query: DialectQueryResolution,
  handle: AnyTable,
  columnName: string,
  relation?: RelationIdentityInput,
): string {
  const matches = query.findColumnMatches(handle, columnName)
  const table = relation ? formatRelationInput(relation) : handle.getTableMetadata().name

  if (matches.length === 1) return matches[0]

  if (matches.length === 0) {
    throw new SchemaError({
      message: `Reference target ${table}.${columnName} is not defined`,
    })
  }

  throw new SchemaError({
    message: `Reference target ${table}.${columnName} is ambiguous`,
  })
}

/**
 * Follows registered foreign-key targets while rejecting unresolved columns and reference
 * cycles.
 *
 * @param query - Resolved query compilation and relation-member lookup operations.
 * @param referenceMetadata - Authored foreign-key metadata whose target type must be
 *   resolved.
 * @param resolving - Reference path used to detect cyclic physical-type lookup.
 * @param dialect - Selected dialect's schema, query, and lifecycle operations.
 * @param resolveColumn - Looks up the referenced column along the current path.
 *
 * @returns Referenced physical type and logical context; unresolved or cyclic chains
 *   throw.
 */
function resolveReferenceDataType(
  query: DialectQueryResolution,
  referenceMetadata: ReferenceMetadata,
  resolving: readonly { handle: AnyTable; column: string }[],
  resolveReference: ReturnType<typeof createReferenceResolver>,
  dialect: Dialect,
  resolveColumn: typeof resolveColumnDataType,
) {
  const target = resolveReferencedHandle(query, referenceMetadata.target.relation)
  const targetLabel = referenceMetadata.target.relation.relation
  const targetColumn = resolveColumnName(
    query,
    target,
    referenceMetadata.target.column,
    referenceMetadata.target.relation,
  )

  if (
    resolving.some(
      (candidate) => candidate.handle === target && candidate.column === targetColumn,
    )
  ) {
    throw new SchemaError({
      message: `Cannot resolve reference-only column type cycle at ${targetLabel}.${targetColumn}`,
    })
  }

  const result = resolveColumn(
    target,
    targetColumn,
    dialect,
    query,
    [...resolving, { handle: target, column: targetColumn }],
    resolveReference,
  )

  if (result === undefined) {
    throw new SchemaError({
      message: `Reference target column ${targetLabel}.${targetColumn} is not defined`,
    })
  }

  return result
}

/**
 * Resolves physical storage and logical schema context, following references as needed.
 *
 * @param handle - Table containing the column.
 * @param columnName - Column name to resolve.
 * @param dialect - Dialect used to infer physical types.
 * @param resolving - Reference targets currently being resolved.
 */
function resolveColumnDataType(
  handle: AnyTable,
  columnName: string,
  dialect: Dialect,
  query: DialectQueryResolution,
  resolving: readonly { handle: AnyTable; column: string }[],
  resolveReference: ReturnType<typeof createReferenceResolver>,
): ColumnValueMapping | undefined {
  const column = tableColumns(handle).get(columnName)

  if (!column) return undefined

  const columnMetadata = column.metadata
  const referenceMetadata = resolveReference(column)

  if (referenceMetadata) {
    const result = resolveReferenceDataType(
      query,
      referenceMetadata,
      resolving,
      resolveReference,
      dialect,
      resolveColumnDataType,
    )

    const selected = columnMetadata?.physicalType?.[dialect.id]
    const codec = effectiveCodec(column, result.context.codec)
    return {
      dataType: selected === undefined ? result.dataType : selected,
      context: { ...result.context, authoredFacts: encodedFacts(column.facts, codec) },
    }
  }

  const selected = columnMetadata?.physicalType?.[dialect.id]
  const codec = effectiveCodec(column)
  const facts = encodedFacts(column.facts, codec)

  try {
    return {
      dataType: selected === undefined ? dialect.schema.inferColumnType(facts) : selected,
      context: { facts, codec },
    }
  } catch (cause) {
    if (!isErrorTag(cause, 'SchemaError')) throw cause

    throw new SchemaError({
      message: `Column ${JSON.stringify(columnName)} in ${formatRelationInput(handle.getTableMetadata().relation)}: ${cause.message}`,
    })
  }
}

/**
 * Gets metadata for a schema-backed column.
 *
 * @param handle - Table containing the column.
 * @param columnName - Column name to inspect.
 */
function columnMeta(handle: AnyTable, columnName: string): ColumnMetadata | undefined {
  return tableColumns(handle).get(columnName)?.metadata
}

/** Excludes write omission, defaults, and nullability from result compatibility. */
function resultFacts(facts: StorageFacts) {
  return {
    kind: facts.outputKind,
    formats: [...facts.stringFormats].sort(),
    numbers: {
      minValue: facts.numberConstraints.minValue,
      maxValue: facts.numberConstraints.maxValue,
      isInteger: facts.numberConstraints.isInteger,
      isSafeInteger: facts.numberConstraints.isSafeInteger,
    },
    json: facts.jsonShape,
    jsonCompatible: facts.jsonOutputCompatible,
    jsonOutput: facts.jsonOutputFingerprint,
    finite: facts.finiteValues
      ?.filter((value) => value !== null)
      .map(
        (value) =>
          `${typeof value}:${typeof value === 'bigint' ? value.toString() : JSON.stringify(value)}`,
      )
      .sort(),
  }
}

/** Compares only facts that determine the native result representation. */
function compoundResultContract(
  handle: AnyTable,
  column: string,
  dialect: Dialect,
  map: ValueMapConfig | undefined,
  columnTypes: ValueMapper['columnTypes'],
  contexts: MappingContexts,
): string {
  if (!productionDialects.includes(dialect))
    throw new QueryError({
      message: 'Set output requires a built-in dialect result contract',
    })

  if (
    contexts.get(handle)?.[column]?.codec ||
    columnMeta(handle, column)?.mapResult ||
    map?.mapResultValue
  )
    throw new QueryError({ message: 'Set output cannot use custom result mappings' })

  const dataType = columnTypes(handle)[column]
  const context = contexts.get(handle)?.[column]
  const facts = context?.facts

  if (!dataType || facts?.outputState !== 'known' || !facts.outputKind)
    throw new QueryError({
      message: 'Set output has no known non-null result representation',
    })

  const authoredFacts = context?.authoredFacts ?? facts

  if (
    facts.outputKind === 'json' &&
    [facts, authoredFacts].some((output) => !output.jsonOutputFingerprint)
  )
    throw new QueryError({
      message: 'Set JSON output has no proven structural result representation',
    })

  return JSON.stringify({
    type: dataType.trim().toLowerCase().replace(/\s+/g, ' '),
    target: resultFacts(facts),
    authored: resultFacts(authoredFacts),
  })
}

/**
 * Preserves existing source hooks while making their storage evidence available to
 * expressions.
 */
function columnResultContract(
  value: Extract<ResultValue, { kind: 'column' }>,
  mapper: ValueMapper,
  dialect: Dialect,
  map: ValueMapConfig | undefined,
  contexts: MappingContexts,
): ResultContract {
  const { handle, column } = value
  const dataType = mapper.columnTypes(handle)[column]
  const context = contexts.get(handle)?.[column]
  const meta = columnMeta(handle, column)
  return {
    dataType,
    outputKind: (context?.authoredFacts ?? context?.facts)?.outputKind,
    standard: !(
      context?.codec ||
      meta?.mapParam ||
      meta?.mapResult ||
      map?.mapParamValue ||
      map?.mapResultValue
    ),
    mapResult: (input) => mapper.mapResultValue(handle, column, input),
    mapParam: (input) => mapper.mapParam(handle, column, input),
    setContract: () =>
      compoundResultContract(
        handle,
        column,
        dialect,
        map,
        (handle) => mapper.columnTypes(handle),
        contexts,
      ),
  }
}

/**
 * Resolves metadata without executing converters; only returned values and authored
 * literals use them.
 */
function resolveResultContract(
  value: ResultValue,
  mapper: ValueMapper,
  dialect: Dialect,
  map: ValueMapConfig | undefined,
  contexts: MappingContexts,
): ResultContract {
  if (value.kind === 'column')
    return columnResultContract(value, mapper, dialect, map, contexts)

  const operand =
    value.kind === 'count'
      ? undefined
      : value.operand && mapper.resultContract(value.operand)

  const resolve = dialect.query.expressionResult

  if (!resolve)
    throw new QueryError({
      message: 'Selected dialect does not provide SQL expression result contracts',
    })

  const resolved = resolve(value.kind, operand)

  if ((value.kind === 'min' || value.kind === 'max') && operand)
    return { ...operand, dataType: resolved.dataType }

  return {
    ...resolved,
    standard: true,
    setContract: () =>
      JSON.stringify({
        type: resolved.dataType.trim().toLowerCase(),
        output: resolved.outputKind,
        encoding: resolved.encoding,
        expression: ['count', 'count_all', 'length'].includes(value.kind)
          ? 'count'
          : resolved.outputKind,
      }),
  }
}

function assertComparableResults(
  left: ResultValue,
  right: ResultValue,
  mapper: ValueMapper,
  dialect: Dialect,
): void {
  if (left.kind === 'column' && right.kind === 'column') return

  const a = mapper.resultContract(left)
  const b = mapper.resultContract(right)
  const customSource =
    !a.standard &&
    !b.standard &&
    a.dataType === b.dataType &&
    a.outputKind === b.outputKind

  if (!customSource && !dialect.query.expressionComparable?.(a, b))
    throw new QueryError({
      message: 'SQL expression operands have incompatible storage representations',
    })
}

/** Proves native storage and rejects effective custom mappings without invoking hooks. */
function numericAssignmentType(
  handle: AnyTable,
  column: string,
  dialect: Dialect,
  map: ValueMapConfig | undefined,
  columnTypes: ValueMapper['columnTypes'],
  contexts: MappingContexts,
): 'integer' | 'float' {
  const meta = columnMeta(handle, column)
  const dataType = columnTypes(handle)[column]
  const context = contexts.get(handle)?.[column]
  const kind = context && dialect.query.numericAssignmentType?.(dataType, context)

  if (
    context?.codec ||
    meta?.mapParam ||
    meta?.mapResult ||
    map?.mapParamValue ||
    map?.mapResultValue ||
    !kind
  ) {
    throw new QueryError({
      message:
        'add requires native numeric storage and standard parameter/result mappings',
    })
  }

  return kind
}

/** Enforce the local column's null policy on conversion results before driver adaptation. */
function convertStorage(
  context: ColumnContext,
  direction: 'encode' | 'decode',
  handle: AnyTable,
  column: string,
  value: unknown,
) {
  const table = handle.getTableMetadata().name
  const result = context.codec!.convert(direction, value, table, column)

  if (
    result === undefined ||
    (result === null && !(context.authoredFacts ?? context.facts).nullable)
  )
    throw new StorageCodecError({
      table,
      column,
      direction,
      message: `Cannot ${direction} storage value for ${table}.${column}`,
      issues: [
        {
          path: [],
          code: 'custom',
          message: 'Storage conversion produced an invalid null or undefined value',
        },
      ],
    })

  return result
}

/**
 * Maps a column parameter using column, client, then dialect overrides.
 *
 * @param handle - Table handle whose schema and relation metadata are required.
 * @param column - Authored column spelling to resolve, map, or compile.
 * @param value - Runtime value to validate, normalize, or map.
 * @param dialect - Selected dialect's schema, query, and lifecycle operations.
 * @param map - Client value-mapping overrides applied before dialect defaults.
 * @param columnTypes - Callback that supplies physical types keyed by authored column
 *   name.
 *
 * @returns The value mapped by the first applicable override, or the unchanged value.
 */
function mapParam(
  handle: AnyTable,
  column: string,
  value: unknown,
  dialect: Dialect,
  map: ValueMapConfig | undefined,
  columnTypes: ValueMapper['columnTypes'],
  contexts: MappingContexts,
): unknown {
  if (value === undefined) return value

  const meta = columnMeta(handle, column)

  if (meta?.mapParam) return meta.mapParam(value)

  const types = columnTypes(handle)

  if (!Object.hasOwn(types, column)) return value

  const dataType = types[column]

  const context = contexts.get(handle)?.[column]

  if (context?.codec) {
    if (value === null) return value

    value = convertStorage(context, 'encode', handle, column, value)
  } else if (map?.mapParamValue) return map.mapParamValue(dataType, value)

  if (dialect.query.mapParamValue) {
    if (context?.facts.checkJsonParameter || context?.authoredFacts?.checkJsonParameter)
      assertJsonParameter(value)

    return dialect.query.mapParamValue(dataType, value, context)
  }

  return value
}

/**
 * Maps a database result value into its declared JavaScript representation.
 *
 * @param handle - Table handle whose schema and relation metadata are required.
 * @param column - Authored column spelling to resolve, map, or compile.
 * @param value - Runtime value to validate, normalize, or map.
 * @param dialect - Selected dialect's schema, query, and lifecycle operations.
 * @param map - Client value-mapping overrides applied before dialect defaults.
 * @param columnTypes - Callback that supplies physical types keyed by authored column
 *   name.
 *
 * @returns The mapped result value, or the unchanged value when no mapper applies.
 */
function mapResultValue(
  handle: AnyTable,
  column: string,
  value: unknown,
  dialect: Dialect,
  map: ValueMapConfig | undefined,
  columnTypes: ValueMapper['columnTypes'],
  contexts: MappingContexts,
): unknown {
  const meta = columnMeta(handle, column)

  if (meta?.mapResult) return meta.mapResult(value)

  const types = columnTypes(handle)

  if (!Object.hasOwn(types, column)) return value

  const dataType = types[column]

  const context = contexts.get(handle)?.[column]

  if (context?.codec && value === null) return null
  if (!context?.codec && map?.mapResultValue) return map.mapResultValue(dataType, value)

  if (dialect.query.mapResultValue) {
    value = dialect.query.mapResultValue(dataType, value, context)
  }

  return context?.codec ? convertStorage(context, 'decode', handle, column, value) : value
}

/**
 * Gets physical SQL data types keyed by column name.
 *
 * @param handle - Table whose column types should be resolved.
 */
function cachedColumnTypes(
  handle: AnyTable,
  typeCache: WeakMap<AnyTable, Record<string, string>>,
  dialect: Dialect,
  query: DialectQueryResolution,
  contexts: MappingContexts,
  map: ValueMapConfig | undefined,
  resolveReference: ReturnType<typeof createReferenceResolver>,
): Record<string, string> {
  const cached = typeCache.get(handle)

  if (cached) return cached

  const types: Record<string, string> = {}
  const logical: Record<string, ColumnContext> = {}

  for (const name of tableColumns(handle).keys()) {
    const dt = resolveColumnDataType(handle, name, dialect, query, [], resolveReference)

    if (dt === undefined) continue

    const meta = columnMeta(handle, name)

    // Global overrides exist only here. Both effective directions must supply a
    // contract before an unsupported built-in mapping can be bypassed.
    const customParam =
      typeof meta?.mapParam === 'function' || typeof map?.mapParamValue === 'function'

    const customResult =
      typeof meta?.mapResult === 'function' || typeof map?.mapResultValue === 'function'

    if (dt.context.codec || !customParam || !customResult) {
      dialect.query.validateValueMapping?.(dt.dataType, dt.context)
    }

    types[name] = dt.dataType
    logical[name] = dt.context
  }

  typeCache.set(handle, types)
  contexts.set(handle, logical)
  return types
}

/**
 * Maps every recognized column value in a result row.
 *
 * @param handle - Table associated with the result row.
 * @param row - Result row to map.
 */
function mapObjectRow(
  handle: AnyTable,
  row: Record<string, unknown>,
  mapResultValueForColumn: (handle: AnyTable, column: string, value: unknown) => unknown,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      mapResultValueForColumn(handle, key, value),
    ]),
  )
}

/**
 * Maps object rows while preserving non-object result values.
 *
 * @param handle - Table associated with the result rows.
 * @param rows - Result values to map.
 */
function mapRows(
  handle: AnyTable,
  rows: unknown[],
  mapResultRow: (
    handle: AnyTable,
    row: Record<string, unknown>,
  ) => Record<string, unknown>,
): unknown[] {
  return rows.map((row) => {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      return row
    }

    return mapResultRow(handle, row as Record<string, unknown>)
  })
}

/**
 * Builds a value mapper: column override → createDatabase map → dialect defaults.
 *
 * @example
 *   const mapper = createValueMapper(dialect)
 *   mapper.mapParam(handle, 'createdAt', new Date())
 *
 * @param dialect - SQL dialect providing default value mapping.
 * @param map - Optional global value mapping overrides.
 * @param registered - Tables available for reference type resolution.
 *
 * @returns Value mapper with `columnTypes`, `mapParam`, `mapResultRow`, and
 *   `mapResultRows`
 */
function createValueMapper(
  dialect: Dialect,
  map?: ValueMapConfig,
  registered: readonly AnyTable[] = [],
  query: DialectQueryResolution = dialect.query.resolve(registered),
): ValueMapper {
  const resolveReference = createReferenceResolver((_, selected) => {
    const target = resolveReferencedHandle(query, selected.metadata.target.relation)

    if (!selected.matchesDeclaration(target))
      throw new SchemaError({
        message: 'Lazy reference target column differs from the registered declaration',
      })
  })

  const typeCache = new WeakMap<AnyTable, Record<string, string>>()
  const contexts: MappingContexts = new WeakMap()
  /** Returns physical SQL types keyed by the table's authored column names. */
  const columnTypes = (handle: AnyTable) =>
    cachedColumnTypes(handle, typeCache, dialect, query, contexts, map, resolveReference)

  /**
   * Maps a SQL result value for a table column.
   *
   * @param handle - Table containing the column.
   * @param column - Column that produced the value.
   * @param value - SQL result value to map.
   */
  const mapResultValueForColumn = (handle: AnyTable, column: string, value: unknown) =>
    mapResultValue(handle, column, value, dialect, map, columnTypes, contexts)

  /** Maps recognized result-column values while preserving the row's other fields. */
  const mapResultRow = (handle: AnyTable, row: Record<string, unknown>) =>
    mapObjectRow(handle, row, mapResultValueForColumn)

  for (const handle of registered) columnTypes(handle)

  const mapper: ValueMapper = {
    resultContract: (value) =>
      resolveResultContract(value, mapper, dialect, map, contexts),
    assertComparable: (left, right) =>
      assertComparableResults(left, right, mapper, dialect),
    numericAssignmentType: (handle, column) =>
      numericAssignmentType(handle, column, dialect, map, columnTypes, contexts),
    columnTypes,
    mapParam: (handle, column, value) =>
      mapParam(handle, column, value, dialect, map, columnTypes, contexts),
    mapResultValue: mapResultValueForColumn,
    mapResultRow,
    mapResultRows: (handle, rows) => mapRows(handle, rows, mapResultRow),
  }

  return mapper
}

export type { ValueMapConfig, ValueMapper }

export { createValueMapper }
