import { tableColumns } from '@/defineTable'
import type {
  AuthoredDesiredColumn,
  AuthoredDesiredSchema,
  AuthoredDesiredTable,
  DialectSchema,
  LoweredDesiredSchema,
  StorageDesiredSchema,
} from '@/dialects'
import type {
  CanonicalIdentifier,
  CanonicalRelationIdentity,
  CanonicalRelationIdentityModule,
  CanonicalRelationRegistry,
} from '@/migrations'
import type { ValueMapConfig } from '@/query'
import type { ReferenceMetadata } from '@/schemas'
import type { ResolvedColumnNames } from '@/schemas/physicalColumn'
import { physicalColumnName } from '@/schemas/physicalColumn'
import type { ResolvedReference, StorageCodec, TableColumn } from '@/schemas/tableColumns'
import {
  createReferenceResolver,
  effectiveCodec,
  encodedFacts,
} from '@/schemas/tableColumns'
import type { AnyTable } from '@/types/tableHandle'
import { MigrationError, isErrorTag } from '@/utils'

type DesiredSchemaPolicy = Pick<DialectSchema, 'lowerDesiredSchema' | 'normalizeDataType'>

/** Share mapping availability between offline registrations and client planning. */
function bindDesiredSchema(
  schema: DesiredSchemaPolicy,
  map?: ValueMapConfig,
): DesiredSchemaPolicy {
  return {
    ...schema,
    lowerDesiredSchema: (graph: AuthoredDesiredSchema) =>
      schema.lowerDesiredSchema(graph, {
        hasGlobalResultMapping: typeof map?.mapResultValue === 'function',
        hasGlobalParameterMapping: typeof map?.mapParamValue === 'function',
      }),
  }
}

/**
 * Checks whether a column is a single-column primary or unique key.
 *
 * @param table - Authored table containing the candidate column.
 * @param column - Column name to check.
 */
function isCandidateKey(table: AuthoredDesiredTable, column: string): boolean {
  const columnKey = table.columns.find((candidate) => candidate.name === column)
    ?.identifier.comparisonKey

  if (columnKey === undefined) return false

  const primaryKey = Array.isArray(table.metadata.primaryKey)
    ? table.metadata.primaryKey
    : [table.metadata.primaryKey]

  if (
    primaryKey.length === 1 &&
    table.columns.find((candidate) => candidate.name === primaryKey[0])?.identifier
      .comparisonKey === columnKey
  )
    return true

  const authoredColumn = table.columns.find(
    (candidate) => candidate.identifier.comparisonKey === columnKey,
  )

  if (authoredColumn?.metadata?.unique) return true

  return (table.metadata.indexes ?? []).some((index) => {
    return (
      index.unique === true &&
      index.columns.length === 1 &&
      table.columns.find((candidate) => candidate.name === index.columns[0])?.identifier
        .comparisonKey === columnKey
    )
  })
}

/**
 * Rejects authored columns that share a canonical comparison key.
 *
 * @param table - Table metadata or evidence used to resolve its members.
 * @param identities - Canonical identity operations for the resolved namespace context.
 */
function assertUniqueColumnNames(
  table: AuthoredDesiredTable,
  identities: CanonicalRelationIdentityModule,
): void {
  const ordered = [...table.columns].sort(
    (left, right) =>
      (left.identifier.comparisonKey < right.identifier.comparisonKey
        ? -1
        : left.identifier.comparisonKey > right.identifier.comparisonKey
          ? 1
          : 0) || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0),
  )

  for (let index = 1; index < ordered.length; index++) {
    const previous = ordered[index - 1]
    const current = ordered[index]

    if (previous.identifier.comparisonKey !== current.identifier.comparisonKey) continue

    throw new MigrationError({
      message: `Duplicate desired columns ${identities.format(table.identity, {
        role: 'column',
        spelling: previous.name,
      })} and ${identities.format(table.identity, {
        role: 'column',
        spelling: current.name,
      })}`,
    })
  }
}

/** Rejects deferred targets that disagree with the registered declaration. */
function validateLazyReference(
  handles: readonly AnyTable[],
  identities: CanonicalRelationIdentityModule,
  selected: ResolvedReference,
): void {
  const reference = selected.metadata
  const relation = identities.resolve(reference.target.relation)
  const matches = handles.filter((handle) =>
    identities.equals(identities.resolve(handle.getTableMetadata().relation), relation),
  )

  if (matches.length !== 1)
    throw new MigrationError({
      message:
        matches.length === 0
          ? `Lazy reference targets unregistered relation ${identities.format(relation)}`
          : `Lazy reference targets ambiguous relation ${identities.format(relation)}`,
    })

  const registered = tableColumns(matches[0]).get(reference.target.column)

  if (!registered || !selected.matchesDeclaration(matches[0]))
    throw new MigrationError({
      message: 'Lazy reference target column differs from the registered declaration',
    })
}

/** Opaque application transforms can inherit a codec through a reference chain. */
function validateLazyStorage(
  source: TableColumn,
  target: AuthoredDesiredColumn,
  codec?: StorageCodec,
) {
  const local = source.facts.outputKind
  const referenced = target.facts.outputKind

  if (local === undefined || referenced === undefined ? !codec : local !== referenced)
    throw new MigrationError({
      message: 'Lazy reference has incompatible local and target column types',
    })
}

/**
 * Checks candidate keys and reference targets across the registered schema graph.
 *
 * @param tables - Authored tables registered for this desired schema.
 * @param identities - Canonical identity operations for the resolved namespace context.
 * @param registry - Identity registry used to resolve registered table handles.
 */
function validateRegisteredTables(
  tables: AuthoredDesiredTable[],
  identities: CanonicalRelationIdentityModule,
  registry: CanonicalRelationRegistry<AuthoredDesiredTable>,
) {
  for (const table of tables) {
    if (table.columns.length === 0) {
      throw new MigrationError({
        message: `table ${identities.format(table.identity)} has no columns`,
      })
    }

    assertUniqueColumnNames(table, identities)
  }

  for (const table of tables) {
    if (registry.has(table.identity)) {
      throw new MigrationError({
        message: `Duplicate registered table ${identities.format(table.identity)}`,
      })
    }

    registry.set(table.identity, table)
  }
}

/** Dialect-bound whole-graph lowering used by generic desired-schema registration. */
type AuthoredDesiredSchemaLowerer = Readonly<{
  /**
   * Resolves authored column storage into the selected dialect's desired-schema
   * representation.
   *
   * @param graph - Registered authored tables and their resolved reference graph.
   *
   * @returns Desired tables with dialect-specific physical storage and resolved
   *   references.
   */
  lowerDesiredSchema(graph: AuthoredDesiredSchema): StorageDesiredSchema
}>

/**
 * Rejects missing target columns and references to unsupported candidate keys.
 *
 * @param target - Identity or evidence required by the current reference or diagnostic.
 * @param reference - Foreign-key target and referential actions.
 * @param sourceName - Source field or module name used in the diagnostic.
 * @param identities - Canonical identity operations for the resolved namespace context.
 * @param referenceIdentity - Resolved canonical identity of the foreign-key target.
 */
function assertReferencedColumn(
  target: AuthoredDesiredTable,
  reference: Readonly<{
    metadata: ReferenceMetadata
    targetRelation: CanonicalRelationIdentity
    targetColumn: CanonicalIdentifier
  }>,
  sourceName: string,
  identities: CanonicalRelationIdentityModule,
  referenceIdentity: CanonicalRelationIdentity,
) {
  if (
    !target.columns.some(
      (candidate) =>
        candidate.identifier.comparisonKey === reference.targetColumn.comparisonKey,
    )
  ) {
    throw new MigrationError({
      message: `Reference ${sourceName} targets missing column ${identities.format(
        referenceIdentity,
        {
          role: 'column',
          spelling: reference.targetColumn.spelling,
        },
      )}`,
    })
  }

  const targetSpelling = target.columns.find(
    (candidate) =>
      candidate.identifier.comparisonKey === reference.targetColumn.comparisonKey,
  )!.name

  if (!isCandidateKey(target, targetSpelling)) {
    throw new MigrationError({
      message: `Reference ${sourceName} must target a single-column primary or unique key; ${identities.format(
        referenceIdentity,
        {
          role: 'column',
          spelling: reference.targetColumn.spelling,
        },
      )} is not a candidate key`,
    })
  }
}

/**
 * Validates a foreign key's target column and supported referential actions.
 *
 * @param table - Table metadata or evidence used to resolve its members.
 * @param column - Authored or observed column metadata used for storage comparison.
 * @param target - Identity or evidence required by the current reference or diagnostic.
 * @param identities - Canonical identity operations for the resolved namespace context.
 */
function assertDesiredReference(
  table: AuthoredDesiredTable,
  column: AuthoredDesiredColumn,
  target: AuthoredDesiredTable | undefined,
  identities: CanonicalRelationIdentityModule,
): void {
  const reference = column.reference

  if (!reference) return

  const referenceIdentity = reference.targetRelation
  const sourceName = identities.format(table.identity, {
    role: 'column',
    spelling: column.name,
  })

  if (!target) {
    throw new MigrationError({
      message: `Reference ${sourceName} targets unregistered relation ${identities.format(referenceIdentity)}`,
    })
  }

  assertReferencedColumn(target, reference, sourceName, identities, referenceIdentity)
}

/** Resolves reference properties exactly, then takes the target storage identifier. */
function resolveReferenceIdentifier(
  reference: ReferenceMetadata,
  handles: readonly AnyTable[],
  identities: CanonicalRelationIdentityModule,
  columnNames?: ResolvedColumnNames,
): CanonicalIdentifier {
  const relation = identities.resolve(reference.target.relation)
  const target = handles.find((handle) =>
    identities.equals(identities.resolve(handle.getTableMetadata().relation), relation),
  )

  if (!target)
    throw new MigrationError({
      message: `Reference targets unregistered relation ${identities.format(relation)}`,
    })

  if (!tableColumns(target).has(reference.target.column))
    throw new MigrationError({
      message: `Reference targets missing application column ${JSON.stringify(reference.target.column)}`,
    })

  return identities.member(
    'column',
    physicalColumnName(target, reference.target.column, columnNames),
  )
}

/**
 * Resolves a handle's columns and references into canonical authored metadata.
 *
 * @param handle - Table handle whose schema and relation metadata are required.
 * @param identities - Canonical identity operations for the resolved namespace context.
 *
 * @returns One canonical registration containing metadata and logical storage facts.
 */
function registerDesiredTable(
  handle: AnyTable,
  handles: readonly AnyTable[],
  resolveReference: ReturnType<typeof createReferenceResolver>,
  identities: CanonicalRelationIdentityModule,
  columnNames?: ResolvedColumnNames,
): AuthoredDesiredTable {
  const metadata = handle.getTableMetadata()
  const identity = identities.resolve(metadata.relation)
  const columns: AuthoredDesiredColumn[] = []

  const entries = tableColumns(handle)
  const references = new Map(
    [...entries]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([name, column]) => [name, resolveReference(column)]),
  )

  for (const [name, column] of entries) {
    const reference = references.get(name)
    const columnMetadata = column.metadata
    const identifier = identities.member(
      'column',
      physicalColumnName(handle, name, columnNames),
    )

    columns.push({
      name,
      identifier,
      facts: column.facts,
      ...(columnMetadata === undefined ? {} : { metadata: columnMetadata }),
      ...(reference === undefined
        ? {}
        : {
            reference: {
              metadata: reference,
              targetRelation: identities.resolve(reference.target.relation),
              targetColumn: resolveReferenceIdentifier(
                reference,
                handles,
                identities,
                columnNames,
              ),
            },
          }),
    })
  }

  return { identity, metadata, columns }
}

/** Registers ordered handles with their per-relation identifier rules. */
function registerDesiredTables(
  handles: readonly AnyTable[],
  resolveReference: ReturnType<typeof createReferenceResolver>,
  identities: CanonicalRelationIdentityModule,
  forRelation: (identity: CanonicalRelationIdentity) => CanonicalRelationIdentityModule,
  columnNames?: ResolvedColumnNames,
): AuthoredDesiredTable[] {
  const orderedHandles = [...handles].sort((left, right) =>
    identities.compare(
      identities.resolve(left.getTableMetadata().relation),
      identities.resolve(right.getTableMetadata().relation),
    ),
  )

  return orderedHandles.map((handle) =>
    registerDesiredTable(
      handle,
      handles,
      resolveReference,
      forRelation(identities.resolve(handle.getTableMetadata().relation)),
      columnNames,
    ),
  )
}

function desiredCodecResolver(
  handles: readonly AnyTable[],
  identities: CanonicalRelationIdentityModule,
  registry: CanonicalRelationRegistry<AuthoredDesiredTable>,
) {
  const localColumns = new Map<AuthoredDesiredColumn, TableColumn>()
  for (const handle of handles) {
    const table = registry.get(identities.resolve(handle.getTableMetadata().relation))!
    for (const column of table.columns)
      localColumns.set(column, tableColumns(handle).get(column.name)!)
  }

  const resolved = new Map<AuthoredDesiredColumn, StorageCodec | undefined>()
  const visiting = new Set<AuthoredDesiredColumn>()
  function resolveCodec(column: AuthoredDesiredColumn): StorageCodec | undefined {
    if (resolved.has(column)) return resolved.get(column)

    // The physical type lowerer diagnoses reference-only cycles.
    if (visiting.has(column)) return undefined

    visiting.add(column)
    const reference = column.reference
    const target =
      reference &&
      registry
        .get(reference.targetRelation)
        ?.columns.find(
          (candidate) =>
            candidate.identifier.comparisonKey === reference.targetColumn.comparisonKey,
        )

    const source = localColumns.get(column)!
    const codec = effectiveCodec(source, target && resolveCodec(target))

    if (source.reference?.kind === 'lazy-reference' && target)
      validateLazyStorage(source, target, codec)

    visiting.delete(column)
    resolved.set(column, codec)
    return codec
  }

  return (column: AuthoredDesiredColumn): AuthoredDesiredColumn => {
    const codec = resolveCodec(column)
    return codec
      ? { ...column, facts: encodedFacts(column.facts, codec), hasStorageCodec: true }
      : column
  }
}

/**
 * Resolves every authored relation/reference against canonical identity before an
 * adapter sees the graph. Cycles are retained; dangling and non-key targets fail here.
 *
 * @example
 *   const desired = registerDesiredSchema([Users], identities)
 *
 * @param handles - Desired table handles to register.
 * @param identities - Identity module used to resolve and validate relations.
 */
function registerDesiredSchema(
  handles: readonly AnyTable[],
  identities: CanonicalRelationIdentityModule,
  forRelation: (
    identity: CanonicalRelationIdentity,
  ) => CanonicalRelationIdentityModule = () => identities,
  columnNames?: ResolvedColumnNames,
): AuthoredDesiredSchema {
  const registry = identities.createRegistry<AuthoredDesiredTable>()
  const resolveReference = createReferenceResolver((_, selected) =>
    validateLazyReference(handles, identities, selected),
  )

  const tables = registerDesiredTables(
    handles,
    resolveReference,
    identities,
    forRelation,
    columnNames,
  )

  validateRegisteredTables(tables, identities, registry)

  const referencedColumns = tables.flatMap((table) =>
    [...table.columns]
      .sort((left, right) =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
      )
      .map((column) => ({ table, column })),
  )

  for (const { table, column } of referencedColumns) {
    if (column.reference)
      assertDesiredReference(
        table,
        column,
        registry.get(column.reference.targetRelation),
        identities,
      )
  }

  const resolveStorage = desiredCodecResolver(handles, identities, registry)
  return Object.freeze({
    tables: Object.freeze(
      tables.map((table) =>
        Object.freeze({
          ...table,
          columns: Object.freeze(table.columns.map(resolveStorage)),
        }),
      ),
    ),
  })
}

/**
 * Lowers the validated desired schema through the selected dialect.
 *
 * @example
 *   const lowered = lowerDesiredSchema([Users], identities, planning.schema)
 *
 * @param handles - Desired table handles to lower.
 * @param identities - Identity module used to resolve and validate relations.
 * @param lowerer - Selected dialect's desired-schema lowering operations.
 *
 * @returns Desired tables with dialect-specific physical storage and resolved references.
 */
function lowerDesiredSchema(
  handles: readonly AnyTable[],
  identities: CanonicalRelationIdentityModule,
  lowerer: AuthoredDesiredSchemaLowerer,
  forRelation?: (identity: CanonicalRelationIdentity) => CanonicalRelationIdentityModule,
  columnNames?: ResolvedColumnNames,
): LoweredDesiredSchema {
  try {
    const graph = registerDesiredSchema(handles, identities, forRelation, columnNames)
    const lowered = lowerer.lowerDesiredSchema(graph)
    const registry = identities.createRegistry<AnyTable>()
    for (const handle of handles)
      registry.set(identities.resolve(handle.getTableMetadata().relation), handle)
    return Object.freeze({
      tables: Object.freeze(
        lowered.tables.map((table) =>
          Object.freeze({ ...table, handle: registry.get(table.identity)! }),
        ),
      ),
    })
  } catch (cause) {
    if (isErrorTag(cause, 'MigrationError')) throw cause
    if (!isErrorTag(cause, 'SchemaError')) throw cause

    throw new MigrationError({
      message: `Desired schema lowering failed: ${cause.message}`,
      cause,
    })
  }
}

export { bindDesiredSchema, registerDesiredSchema, lowerDesiredSchema }
