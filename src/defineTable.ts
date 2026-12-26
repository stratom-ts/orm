import type {
  InferOutput,
  MetadataAction,
  ObjectEntries,
  ObjectSchema,
  SchemaWithPipe,
  TitleAction,
} from 'valibot'
import { object, pipe, title, unknown } from 'valibot'

import type {
  ColumnMetadata,
  NamespaceIdentifierInput,
  ReferenceMetadata,
  RelationIdentityInput,
  TableMetadata,
  TableOptions,
  TableSchema,
} from '@/schemas'
import { getTableMetadata, table } from '@/schemas'
import { validateRelationInput } from '@/schemas/actions/relation'
import type { TableColumn, TableColumns } from '@/schemas/tableColumns'
import { valibotTableColumns } from '@/schemas/valibot/tableColumns'
import { valibotWriteParser } from '@/schemas/valibot/writeParser'
import type { WriteParser } from '@/schemas/writeParser'
import type { StorageDefault } from '@/storage'
import type {
  ColumnRef,
  ColumnRefsOf,
  CteHandle,
  ReadSource,
  SchemaNameOf,
  TableHandle,
} from '@/types'
import { TABLE_HANDLE } from '@/types'
import type { ColumnTypes, WithColumnTypes } from '@/types/columnTypes'
import { cteAliases, cteHandles } from '@/types/cte'
import type { AnySource, TypedTable } from '@/types/tableHandle'
import { QueryError, SchemaError, assertNonEmptyString } from '@/utils'

/** Handle methods that must not collide with column names. */
const RESERVED_HANDLE_KEYS = new Set(['getSchema', 'getTableMetadata'])

/** Shared across compatible package copies; bump the key for an incompatible handle ABI. */
const TABLE_HANDLE_REGISTRY_KEY = Symbol.for('stratom.TableHandle.registry.v1')

type RegisteredTableHandleMethods = {
  getSchema: () => unknown
  getTableMetadata: () => unknown
  parseWrite?: WriteParser
  columns?: TableColumns
}

type GlobalWithTableHandleRegistry = typeof globalThis & {
  [TABLE_HANDLE_REGISTRY_KEY]?: WeakMap<object, RegisteredTableHandleMethods>
}

const globalWithTableHandleRegistry = globalThis as GlobalWithTableHandleRegistry
const existingTableHandles = globalWithTableHandleRegistry[TABLE_HANDLE_REGISTRY_KEY]
const definedTableHandles =
  existingTableHandles instanceof WeakMap
    ? existingTableHandles
    : new WeakMap<object, RegisteredTableHandleMethods>()

globalWithTableHandleRegistry[TABLE_HANDLE_REGISTRY_KEY] = definedTableHandles

/** Handles from earlier v1 package copies always carry Valibot schemas. */
function getWriteParser(handle: TableHandle): WriteParser {
  return (
    definedTableHandles.get(handle)?.parseWrite ?? valibotWriteParser(handle.getSchema())
  )
}

function tableColumns(handle: TableHandle): TableColumns {
  return (
    definedTableHandles.get(handle)?.columns ?? valibotTableColumns(handle.getSchema())
  )
}

/**
 * Asserts that the primary key names one or more declared columns.
 *
 * @example
 *   validatePrimaryKey(columns, { name: 'users', primaryKey: 'id' })
 *
 * @param columns - The declared table columns.
 * @param metadata - Table metadata containing the primary key definition.
 *
 * @throws SchemaError - When the key is empty or references an unknown column
 */
function validatePrimaryKey(columns: TableColumns, metadata: TableMetadata): void {
  const primaryKeys = Array.isArray(metadata.primaryKey)
    ? metadata.primaryKey
    : [metadata.primaryKey]

  if (primaryKeys.length === 0) {
    throw new SchemaError({
      message: 'primaryKey must be a column name or non-empty array of column names',
    })
  }

  for (const pk of primaryKeys) {
    assertNonEmptyString(pk, 'primaryKey column')

    if (!columns.has(pk)) {
      throw new SchemaError({
        message: `primaryKey column "${pk}" is not defined on table "${metadata.name}"`,
      })
    }
  }

  if (new Set(primaryKeys).size !== primaryKeys.length) {
    throw new SchemaError({
      message: `primaryKey on table "${metadata.name}" contains duplicate columns`,
    })
  }

  for (const pk of primaryKeys) {
    if (columns.get(pk)!.facts.nullable) {
      throw new SchemaError({
        message: `primaryKey column "${pk}" on table "${metadata.name}" cannot be nullable`,
      })
    }
  }
}

/**
 * Rejects empty, unknown, or repeated columns in a declared index.
 *
 * @param columns - Ordered column names, references, or observations used by this
 *   operation.
 * @param columnNames - Declared column spellings used to validate member references.
 * @param metadata - Authored schema metadata used for validation and storage rules.
 */
function assertIndexColumns(
  columns: readonly string[],
  columnNames: string[],
  metadata: TableMetadata,
) {
  for (const column of columns) assertNonEmptyString(column, 'index column')
  const unknownColumn = columns.find((column) => !columnNames.includes(column))

  if (unknownColumn !== undefined) {
    throw new SchemaError({
      message: `index column "${unknownColumn}" is not defined on table "${metadata.name}"`,
    })
  }

  if (new Set(columns).size !== columns.length) {
    throw new SchemaError({
      message: `index on table "${metadata.name}" contains duplicate columns`,
    })
  }
}

/**
 * Asserts every index has a valid name and references only declared columns.
 *
 * @example
 *   validateIndexes({ name: 'users', indexes: [{ columns: ['email'] }] }, ['id', 'email'])
 *
 * @param metadata - Table metadata containing index definitions.
 * @param columnNames - Declared column names on the table.
 *
 * @throws SchemaError - When an index has no columns or references an unknown column
 */
function validateIndexes(metadata: TableMetadata, columnNames: string[]): void {
  if (!metadata.indexes) {
    return
  }

  const names = new Set<string>()
  const definitions = new Set<string>()

  for (const raw of metadata.indexes) {
    const index = raw
    const columns = (index as { columns?: readonly string[] }).columns

    if (index.name !== undefined) {
      assertNonEmptyString(index.name, 'index name')
    }

    if (!columns || columns.length === 0) {
      throw new SchemaError({
        message: `index on table "${metadata.name}" must list at least one column`,
      })
    }

    assertIndexColumns(columns, columnNames, metadata)

    const definition = JSON.stringify([columns, index.unique ?? false])

    if (definitions.has(definition)) {
      throw new SchemaError({
        message: `duplicate index definition on table "${metadata.name}"`,
      })
    }

    definitions.add(definition)

    if (index.name === undefined) continue

    if (names.has(index.name)) {
      throw new SchemaError({
        message: `duplicate explicit index name "${index.name}" on table "${metadata.name}"`,
      })
    }

    names.add(index.name)
  }
}

/**
 * Asserts dialect-independent column option combinations are valid.
 *
 * @example
 *   validateColumnOptions('users', 'name', column)
 *
 * @param tableName - Table name for error context.
 * @param columnName - Column name for error context.
 * @param column - Local column evidence.
 *
 * @throws SchemaError - When contradictory column options are set
 */
function validateColumnOptions(
  tableName: string,
  columnName: string,
  column: TableColumn,
): void {
  const { metadata } = column

  if (!metadata) return

  const hasDefault = metadata.databaseDefault !== undefined
  const hasGeneration = metadata.generation !== undefined

  if (hasDefault && hasGeneration) {
    throw new SchemaError({
      message: `column "${columnName}" on table "${tableName}" cannot combine a default with identity generation`,
    })
  }

  if (
    !column.facts.nullable &&
    metadata.databaseDefault?.kind === 'literal' &&
    metadata.databaseDefault.value === null
  ) {
    throw new SchemaError({
      message: `NOT NULL column "${columnName}" on table "${tableName}" cannot have a null database default`,
    })
  }
}

/**
 * Asserts a foreign-key reference has a structured relation-and-column target.
 *
 * @example
 *   validateColumnReference('authorId', {
 *     target: { relation: { relation: 'users' }, column: 'id' },
 *   })
 *
 * @param columnName - Column name for error context.
 * @param ref - Reference metadata to validate.
 *
 * @throws SchemaError - When the reference target relation or column is invalid
 */
function validateColumnReference(columnName: string, ref: ReferenceMetadata): void {
  const target = ref.target as unknown

  if (typeof target !== 'object' || target === null) {
    throw new SchemaError({
      message: `reference on column "${columnName}" is missing a structured target`,
    })
  }

  const candidate = target as { relation?: unknown; column?: unknown }

  if (typeof candidate.relation !== 'object' || candidate.relation === null) {
    throw new SchemaError({
      message: `reference on column "${columnName}" is missing a target relation`,
    })
  }

  validateRelationInput(candidate.relation as RelationIdentityInput)
  assertNonEmptyString(candidate.column, 'referenced column')
}

/**
 * Checks whether a column has a database, generated, or schema default value source.
 *
 * @example
 *   hasValueSource(
 *     { kind: 'column', databaseDefault: { kind: 'literal', value: 0 } },
 *     { kind: 'absent' },
 *   ) // true
 *   hasValueSource(undefined, { kind: 'absent' }) // false
 *
 * @param metadata - Column metadata that may contain a database default or generation.
 * @param schemaDefault - Default value from the Valibot schema.
 *
 * @returns `true` when the column has any value source
 */
function hasValueSource(
  metadata: ColumnMetadata | undefined,
  schemaDefault: StorageDefault,
): boolean {
  return (
    metadata?.databaseDefault !== undefined ||
    metadata?.generation !== undefined ||
    schemaDefault.kind !== 'absent'
  )
}

/**
 * Asserts optional NOT NULL columns have a default or generated value.
 *
 * @example
 *   validateOptionalColumn('users', 'status', column)
 *
 * @param tableName - Table name for error context.
 * @param columnName - Column name for error context.
 * @param column - Local column evidence.
 *
 * @throws SchemaError - When an optional NOT NULL column lacks a value source
 */
function validateOptionalColumn(
  tableName: string,
  columnName: string,
  column: TableColumn,
): void {
  const analysis = column.facts

  if (!analysis.omitOnInsert || analysis.nullable) return

  const { metadata } = column
  const schemaDefault = analysis.schemaDefault

  if (
    (metadata?.databaseDefault?.kind === 'literal' &&
      metadata.databaseDefault.value === null) ||
    (schemaDefault.kind === 'value' && schemaDefault.value === null)
  ) {
    throw new SchemaError({
      message: `optional NOT NULL column "${columnName}" on table "${tableName}" cannot default to null`,
    })
  }

  if (!hasValueSource(metadata, schemaDefault)) {
    throw new SchemaError({
      message: `optional NOT NULL column "${columnName}" on table "${tableName}" requires a default or generated value`,
    })
  }
}

/**
 * Asserts every declared column's portable reference/storage rules are valid.
 *
 * @example
 *   validateColumns(columns, 'users')
 *
 * @param columns - The declared table columns.
 * @param tableName - Table name for error context.
 *
 * @throws SchemaError - When portable column structure is invalid
 */
function validateColumns(columns: TableColumns, tableName: string): void {
  for (const [columnName, column] of columns) {
    const { reference } = column
    validateOptionalColumn(tableName, columnName, column)
    validateColumnOptions(tableName, columnName, column)

    if (!reference) continue
    if (reference.kind === 'reference') validateColumnReference(columnName, reference)

    const actions = [reference.onDelete, reference.onUpdate]

    if (actions.includes('set null') && !column.facts.nullable) {
      throw new SchemaError({
        message: `reference on "${tableName}.${columnName}" uses SET NULL but local storage is NOT NULL`,
      })
    }

    if (
      actions.includes('set default') &&
      column.metadata?.databaseDefault === undefined
    ) {
      throw new SchemaError({
        message: `reference on "${tableName}.${columnName}" uses SET DEFAULT without a database default`,
      })
    }
  }
}

/**
 * Asserts that table metadata is internally consistent before a handle is built.
 *
 * Checks the table relation, the primary key, every index, and each column's
 * portable column structure against the declared columns.
 *
 * @example
 *   validateTableMetadata(columns, metadata)
 *
 * @param columns - The declared table columns.
 * @param metadata - Resolved `table()` metadata (relation, primaryKey, indexes)
 *
 * @throws SchemaError - When any name, key, index, or portable column rule is invalid
 */
function validateTableMetadata(columns: TableColumns, metadata: TableMetadata): void {
  assertNonEmptyString(metadata.name, 'table name')
  validateRelationInput(metadata.relation)

  validatePrimaryKey(columns, metadata)
  validateIndexes(metadata, [...columns.keys()])
  validateColumns(columns, metadata.name)
}

/**
 * Builds typed column references from the validated table metadata.
 *
 * @param columnNames - Declared column spellings used to validate member references.
 * @param columns - Ordered column names, references, or observations used by this
 *   operation.
 * @param metadata - Authored schema metadata used for validation and storage rules.
 * @param schema - Valibot schema used to read validation, storage, and metadata facts.
 *
 * @returns Typed column references from the validated table metadata.
 */
function createColumnRefs<
  S extends TableSchema,
  TRelation extends RelationIdentityInput = RelationIdentityInput,
>(
  columnNames: string[],
  columns: Record<string, ColumnRef>,
  metadata: TableMetadata,
  schema: S,
) {
  for (const columnName of columnNames) {
    columns[columnName] = {
      relation: metadata.relation,
      column: columnName,
      __type: undefined,
    }
  }

  // Column refs first; reserved handle methods win if a column reuses those names.
  const handle = {
    ...(columns as ColumnRefsOf<S, TRelation>),
    [TABLE_HANDLE]: true as const,
    /** Returns the original table schema. */
    getSchema: () => schema,
    /** Returns the validated table metadata. */
    getTableMetadata: () => metadata as TableMetadata<SchemaNameOf<S>>,
  }

  return handle
}

/**
 * Validates Valibot table metadata and returns a table handle with typed column refs.
 *
 * @example
 *   const handle = buildTableHandle(schema)
 *   handle.getSchema() // the original schema
 *
 * @param schema - Valibot object schema with `title()` and `table()` metadata.
 *
 * @returns Table handle for registration, queries, and column references
 *
 * @throws SchemaError - When metadata is missing or invalid
 */
function buildTableHandle<
  S extends TableSchema,
  TRelation extends RelationIdentityInput = RelationIdentityInput,
>(schema: S): TableHandle<S, TRelation> {
  const metadata = getTableMetadata(schema)

  if (!metadata) {
    throw new SchemaError({
      message: 'defineTable requires table() metadata (name, primaryKey) on the schema',
    })
  }

  const fields = valibotTableColumns(schema)
  const columnNames = [...fields.keys()]

  if (columnNames.length === 0) {
    throw new SchemaError({
      message: `table "${metadata.name}" must define at least one column`,
    })
  }

  for (const columnName of columnNames) {
    if (RESERVED_HANDLE_KEYS.has(columnName)) {
      throw new SchemaError({
        message: `column name "${columnName}" is reserved as a table handle method; rename the column`,
      })
    }
  }

  validateTableMetadata(fields, metadata)

  const columns = {} as Record<string, ColumnRef>

  const handle = createColumnRefs<S, TRelation>(columnNames, columns, metadata, schema)

  definedTableHandles.set(handle, {
    getSchema: handle.getSchema,
    getTableMetadata: handle.getTableMetadata,
    parseWrite: valibotWriteParser(schema),
    columns: fields,
  })

  return handle as TableHandle<S, TRelation>
}

type RelationForNamespace<
  TName extends string,
  TNamespace extends readonly NamespaceIdentifierInput[] | undefined,
> = TNamespace extends readonly NamespaceIdentifierInput[]
  ? TNamespace extends readonly []
    ? Readonly<{ relation: TName }>
    : Readonly<{ namespace: TNamespace; relation: TName }>
  : Readonly<{ relation: TName }>

type DefinedTableSchema<
  TName extends string,
  TCols extends ObjectEntries,
> = SchemaWithPipe<
  readonly [
    ObjectSchema<TCols, undefined>,
    TitleAction<InferOutput<ObjectSchema<TCols, undefined>>, TName>,
    MetadataAction<InferOutput<ObjectSchema<TCols, undefined>>, TableMetadata<TName>>,
  ]
>

/**
 * Defines a table from a name, object schema or entries, and table options.
 *
 * Column values are Valibot schemas carrying `column()` / `reference()`
 * metadata. `primaryKey` and index `columns` are constrained to the declared
 * column names, so referencing an unknown column is a compile error.
 *
 * Object schemas contribute their entries only. Object-level actions and error
 * messages do not carry over to the table schema.
 *
 * @example
 *   const User = defineTable(
 *     'users',
 *     {
 *       id: pipe(
 *         number(),
 *         column({ generation: { kind: 'identity', mode: 'byDefault' } }),
 *       ),
 *       email: pipe(
 *         string(),
 *         column({ physicalType: { postgresql: 'varchar(255)' }, unique: true }),
 *       ),
 *     },
 *     {
 *       namespace: [{ role: 'schema', spelling: 'public' }],
 *       primaryKey: 'id',
 *       indexes: [{ columns: ['email'], unique: true }],
 *     },
 *   )
 *   User.email // column ref
 *
 * @param name - Database table name (also the logical name on column refs)
 * @param columns - Valibot object schema or map of column names to column schemas.
 * @param options - Primary key, optional namespace intent, and indexes.
 *
 * @returns Table handle for registration, queries, and column references
 *
 * @throws {SchemaError} The table name, columns, keys, indexes, or references are
 *   invalid.
 */
function defineTable<
  const TName extends string,
  TCols extends ObjectEntries,
  const TNamespace extends readonly NamespaceIdentifierInput[] | undefined = undefined,
>(
  name: TName,
  columns: TCols | Pick<ObjectSchema<TCols, undefined>, 'kind' | 'type' | 'entries'>,
  options: TableOptions<TCols, TNamespace>,
): TableHandle<
  DefinedTableSchema<TName, TCols>,
  RelationForNamespace<TName, TNamespace>
> {
  const entries = (
    columns.kind === 'schema' && columns.type === 'object' ? columns.entries : columns
  ) as TCols

  const schema = pipe(object(entries), title(name), table({ name, ...options }))
  return buildTableHandle<typeof schema, RelationForNamespace<TName, TNamespace>>(schema)
}

/**
 * Type guard for values produced by `defineTable`.
 *
 * @example
 *   if (isTableHandle(value)) {
 *     const info = value.getTableMetadata()
 *   }
 *
 * @param value - Value to check.
 *
 * @returns `true` if `value` is a table handle from `defineTable`
 */
function isTableHandle(value: unknown): value is TableHandle {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const registeredMethods = definedTableHandles.get(value)

  if (!registeredMethods) return false

  const candidate = value as {
    [TABLE_HANDLE]?: unknown
    getSchema?: unknown
    getTableMetadata?: unknown
  }

  try {
    return (
      candidate[TABLE_HANDLE] === true &&
      candidate.getSchema === registeredMethods.getSchema &&
      candidate.getTableMetadata === registeredMethods.getTableMetadata
    )
  } catch {
    return false
  }
}

/**
 * Keep the native schema available for compatibility while registering only
 * output names. A CTE never enters the physical table registry.
 */
function defineCteSource(name: string, names: readonly string[]): CteHandle {
  const relation = { relation: name, cte: true as const }
  const entries = Object.fromEntries(names.map((column) => [column, unknown()]))
  const handle = {
    getSchema: () => ({ entries }),
    getTableMetadata: () => ({ name, relation }),
  }

  for (const column of names) {
    if (Object.hasOwn(handle, column))
      throw new QueryError({ message: 'Reserved CTE output name' })

    Object.defineProperty(handle, column, {
      value: { relation, column, __type: undefined },
      enumerable: true,
    })
  }

  // Wildcards use property order, which sorts integer keys before other names.
  cteHandles.set(handle, Object.keys(entries))
  return handle as unknown as CteHandle
}

/** CTEs expose output names without acquiring physical table authority. */
function sourceColumnNames(source: AnySource): readonly string[] {
  return isTableHandle(source)
    ? [...tableColumns(source).keys()]
    : (cteHandles.get(source) ?? [])
}

const aliasSources = new WeakMap<object, TableHandle>()
const aliasOccurrences = new WeakMap<object, string>()

function aliasTable<
  S extends TableSchema,
  R extends RelationIdentityInput,
  const N extends string,
>(table: TableHandle<S, R>, name: N): TableHandle<S, R & { readonly alias: N }> {
  if (!isTableHandle(table))
    throw new SchemaError({ message: 'alias requires a defined table' })

  assertNonEmptyString(name, 'query alias')
  const metadata = table.getTableMetadata()
  const relation = { ...metadata.relation, alias: name }
  const handle = {
    [TABLE_HANDLE]: true,
    getSchema: () => table.getSchema(),
    getTableMetadata: () => ({ ...metadata, relation }),
  }

  const columns = tableColumns(table)
  for (const column of columns.keys()) {
    Object.defineProperty(handle, column, {
      value: { relation, column, __type: undefined },
      enumerable: true,
    })
  }

  definedTableHandles.set(handle, {
    getSchema: handle.getSchema,
    getTableMetadata: handle.getTableMetadata,
    parseWrite: getWriteParser(table),
    columns,
  })

  aliasSources.set(handle, table)
  aliasOccurrences.set(relation, name)
  return handle as TableHandle<S, R & { readonly alias: N }>
}

/** A distinct occurrence of a registered table in a query. */
function alias<
  R,
  TName extends string,
  TRelation extends RelationIdentityInput,
  const N extends string,
>(
  table: CteHandle<R, TName, TRelation>,
  name: N,
): CteHandle<R, TName, Omit<TRelation, 'alias'> & { readonly alias: N }>
function alias<
  Native,
  Name extends string,
  Columns extends ColumnTypes,
  R extends RelationIdentityInput,
  const N extends string,
>(
  table: TypedTable<Native, Name, Columns, R> &
    WithColumnTypes<Columns> &
    (Native extends TableSchema ? never : unknown),
  name: N,
): TypedTable<Native, Name, Columns, R & { readonly alias: N }>
function alias<
  S extends TableSchema,
  R extends RelationIdentityInput,
  const N extends string,
>(table: TableHandle<S, R>, name: N): TableHandle<S, R & { readonly alias: N }>

function alias(table: unknown, name: string): unknown {
  if (typeof table === 'object' && table !== null && cteHandles.has(table)) {
    const source = table as ReadSource
    assertNonEmptyString(name, 'query alias')
    const relation = { ...source.getTableMetadata().relation, alias: name }
    const handle = {
      getSchema: () => source.getSchema(),
      getTableMetadata: () => ({ ...source.getTableMetadata(), relation }),
    }

    const names = sourceColumnNames(source)
    for (const column of names)
      Object.defineProperty(handle, column, {
        value: { relation, column, __type: undefined },
        enumerable: true,
      })
    cteHandles.set(handle, names)
    cteAliases.set(handle, source)
    aliasOccurrences.set(relation, name)
    return handle
  }

  return aliasTable(table as TableHandle, name)
}

function baseTable(handle: TableHandle): TableHandle {
  const base = aliasSources.get(handle)
  return base ? baseTable(base) : handle
}

function occurrenceAlias(relation: RelationIdentityInput): string | undefined {
  return aliasOccurrences.get(relation)
}

export {
  defineTable,
  defineCteSource,
  isTableHandle,
  alias,
  baseTable,
  occurrenceAlias,
  getWriteParser,
  tableColumns,
  sourceColumnNames,
}
