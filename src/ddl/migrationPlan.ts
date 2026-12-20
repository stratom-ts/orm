import type {
  CatalogSnapshot,
  DialectIdentity,
  DialectNaming,
  DialectSchema,
  LoweredDesiredColumn,
  LoweredDesiredSchema,
  LoweredDesiredTable,
} from '@/dialects'
import type {
  CanonicalIdentifier,
  CanonicalNamespaceSegment,
  CanonicalRelationIdentity,
  CanonicalRelationIdentityModule,
  CanonicalRelationRegistry,
  MigrationOwnershipDeclaration,
  NamespaceContext,
  PhysicalNameRegistry,
  PhysicalNameSeed,
  ResolvedMigrationOwnership,
} from '@/migrations'
import { MigrationOwnershipSchemaError, resolveMigrationOwnership } from '@/migrations'
import type { NamespaceIdentifierInput } from '@/schemas'
import { getReferenceMetadata } from '@/schemas'
import type { ResolvedColumnNames } from '@/schemas/physicalColumn'
import { columnNamesFingerprint } from '@/schemas/physicalColumn'
import type { TableHandle } from '@/types'
import type { AnySchema } from '@/types/schema'
import { MigrationError, isErrorTag } from '@/utils'

import { lowerDesiredSchema } from './desiredSchema'
import {
  appendMissingColumnConstraints,
  collectConstraintIssues,
  structuredReference,
} from './planning/constraints'
import type { DesiredIndex, IndexRepair } from './planning/indexes'
import {
  appendIndexCreation,
  desiredIndexes,
  reconcileIndexes,
  validateDesiredIndexes,
} from './planning/indexes'
import {
  compareCodeUnits,
  compareStringArrays,
  memberIdentifier,
} from './planning/members'
import type { ConstraintReservations } from './planning/reservations'
import {
  createDesiredNameReservations,
  reserveCreatedPrimaryKey,
  reservePlanningCatalogNames,
} from './planning/reservations'
import type {
  MigrationColumnReference,
  MigrationColumnTarget,
  MigrationIndexTarget,
  MigrationNamespaceTarget,
  MigrationRelationTarget,
  MigrationStep,
  MigrationTarget,
  PlanningIssue,
} from './planning/types'
import type {
  PlanningCatalogColumn as CatalogColumn,
  PlanningCatalogTable as CatalogTable,
  PlanningCatalog,
} from './planningCatalog'
import { catalogForPlanning } from './planningCatalog'
import type { MigrationColumnRename } from './renameColumn'
import { projectColumnRenames } from './renameColumn'

type MigrationPlan = Readonly<{
  steps: readonly MigrationStep[]
}>

/**
 * Resolved semantics every step of one Migration Plan was built under. Lowering must
 * reject a plan whose profile does not match its own dialect and registration inputs.
 */
type MigrationSemanticProfile = Readonly<{
  /** Canonical effective-name map for a client with resolved column names. */
  columnNamesFingerprint?: string
  /** Stable identity semantic key supplied by the selected Dialect member. */
  identityAdapter: string
  namespaceContext: NamespaceContext
  registrationDefault?: readonly NamespaceIdentifierInput[]
}>

/**
 * Dialect-neutral planning context bound by one selected migration member.
 *
 * The pure planner depends only on the semantic policies needed to reconcile desired
 * and observed state. It does not select those policies from the complete Dialect.
 */
type MigrationPlanningContext = Readonly<{
  /** Client snapshot shared by desired-schema lowering, indexes and references. */
  columnNames?: ResolvedColumnNames
  identity: DialectIdentity
  naming: DialectNaming
  schema: Readonly<{
    /**
     * Resolves authored column storage into the selected dialect's desired-schema
     * representation.
     *
     * @param graph - Registered authored tables and their resolved reference graph.
     *
     * @returns Desired tables with dialect-specific physical storage and resolved
     *   references.
     */
    lowerDesiredSchema: DialectSchema['lowerDesiredSchema']
    /**
     * Normalizes physical SQL type spelling for stable schema comparison.
     *
     * @param dataType - Physical SQL type used for validation, comparison, or value
     *   mapping.
     *
     * @returns The normalized type spelling used for storage equality.
     */
    normalizeDataType(dataType: string): string
  }>
}>

const MIGRATION_PHASE: Record<MigrationStep['kind'], number> = {
  ensure_namespace: 0,
  create_table: 1,
  rename_column: 1.5,
  add_column: 2,
  alter_column_type: 3,
  drop_not_null: 4,
  set_not_null: 5,
  create_index: 6,
  add_unique_constraint: 7,
  add_foreign_key: 8,
  drop_index: 9,
  drop_column: 10,
  drop_table: 11,
}

// Issues sort by schema/table/member first; this rank resolves one target's properties.
const ISSUE_PROPERTY_ORDER: Record<PlanningIssue['property'], number> = {
  // Relation and member order come first. Identifier failures precede all other
  // properties of the same target because that target cannot be addressed safely.
  identifier: -1,
  invalid_desired_table: 0,
  duplicate_registered_table: 1,
  duplicate_catalog_table: 2,
  duplicate_catalog_column: 3,
  duplicate_catalog_index: 4,
  primary_key: 5,
  unique_constraint: 6,
  foreign_key: 7,
  default: 8,
  identity: 9,
  index_definition: 10,
  ambiguous_semantic_match: 11,
  unsupported_catalog_semantics: 12,
  opaque_catalog_object: 13,
}

/**
 * Collects only recognized naming failures. Invalid members stay internal until issue
 * selection.
 */
class RankedNames {
  constructor(
    readonly originalIdentity: CanonicalRelationIdentityModule,
    readonly original: DialectNaming,
    readonly issues: PlanningIssue[],
    readonly defaultNamespace: readonly NamespaceIdentifierInput[],
  ) {}

  record(
    identity: CanonicalRelationIdentity,
    target: string,
    description: string,
    cause: unknown,
  ) {
    if (!isErrorTag(cause, 'SchemaError')) throw cause

    this.issues.push({
      identity,
      target,
      property: 'identifier',
      message: `Cannot address ${description} of ${this.originalIdentity.format(identity)}: ${cause.message}`,
      cause,
    })
  }

  validate(
    identity: CanonicalRelationIdentity,
    name: string,
    description: string,
    target = name,
  ) {
    try {
      this.original.validate(name, description)
    } catch (cause) {
      this.record(identity, target, `${description} ${JSON.stringify(name)}`, cause)
    }
  }

  resolve = (
    input: Parameters<CanonicalRelationIdentityModule['resolve']>[0],
  ): CanonicalRelationIdentity => {
    try {
      return this.originalIdentity.resolve(input)
    } catch (cause) {
      if (!isErrorTag(cause, 'SchemaError')) throw cause

      return this.rejectedRelation(input)
    }
  }

  rejectedRelation(
    input: Parameters<CanonicalRelationIdentityModule['resolve']>[0],
    namespaceOnly = false,
  ): CanonicalRelationIdentity {
    const rejected: { spelling: string; role: string; cause: unknown }[] = []
    const safe = (spelling: string, role: string) => {
      try {
        this.originalIdentity.member('namespace', spelling)
        return spelling
      } catch (cause) {
        if (!isErrorTag(cause, 'SchemaError')) throw cause

        rejected.push({ spelling, role, cause })
        return '__stratom_rejected_identifier__'
      }
    }

    const namespace = (input.namespace ?? this.defaultNamespace).map((segment) => ({
      role: segment.role,
      spelling: safe(segment.spelling, segment.role),
    }))

    const relation = safe(input.relation, 'relation')
    const resolved = this.originalIdentity.resolve({ namespace, relation })

    const restore = (role: string, identifier: CanonicalIdentifier) => {
      const invalid = rejected.find((entry) => entry.role === role)
      return invalid
        ? { spelling: invalid.spelling, comparisonKey: invalid.spelling }
        : identifier
    }

    const identity = {
      namespace: resolved.namespace.map((segment) => ({
        ...segment,
        identifier: restore(segment.role, segment.identifier),
      })),
      relation: namespaceOnly
        ? { spelling: '', comparisonKey: '' }
        : restore('relation', resolved.relation),
    }

    for (const entry of rejected)
      this.record(
        identity,
        '',
        `${entry.role} ${JSON.stringify(entry.spelling)}`,
        entry.cause,
      )
    return identity
  }

  get identities(): CanonicalRelationIdentityModule {
    return {
      ...this.originalIdentity,
      resolve: this.resolve,
      resolveNamespace: (namespace) => {
        try {
          return this.originalIdentity.resolveNamespace(namespace)
        } catch (cause) {
          if (!isErrorTag(cause, 'SchemaError')) throw cause

          return this.rejectedRelation(
            { namespace: namespace ?? this.defaultNamespace, relation: '__namespace__' },
            true,
          ).namespace
        }
      },
    }
  }

  get naming(): DialectNaming {
    return {
      ...this.original,
      generate: (seed) => this.generate(seed),
      createRegistry: () => this.createRegistry(),
    }
  }

  generate(seed: PhysicalNameSeed): string {
    try {
      const name = this.original.generate(seed)
      this.validate(seed.owner, name, `generated ${seed.kind} name`, this.targetKey(name))
      return name
    } catch (cause) {
      this.record(seed.owner, '', `generated ${seed.kind} name`, cause)
      return ''
    }
  }

  createRegistry(): PhysicalNameRegistry {
    const registry = this.original.createRegistry()
    return {
      reserve: (options) => {
        try {
          registry.reserve(options)
        } catch (cause) {
          this.record(
            options.owner,
            options.kind === 'relation' ? '' : this.targetKey(options.name),
            `${options.description} ${JSON.stringify(options.name)}`,
            cause,
          )
        }
      },
    }
  }

  namingFor(identity: CanonicalRelationIdentity): DialectNaming {
    return {
      ...this.naming,
      validate: (name, description) => {
        const relationTarget = description.endsWith('identifier')
        this.validate(
          identity,
          name,
          description,
          relationTarget ? '' : this.targetKey(name),
        )
      },
    }
  }

  targetKey(spelling: string): string {
    try {
      return this.originalIdentity.member('namespace', spelling).comparisonKey
    } catch (cause) {
      if (!isErrorTag(cause, 'SchemaError')) throw cause

      return spelling
    }
  }

  identitiesFor = (
    identity: CanonicalRelationIdentity,
  ): CanonicalRelationIdentityModule => {
    return {
      ...this.identities,
      member: (role, spelling) => {
        try {
          const identifier = this.originalIdentity.member(role, spelling)
          this.validate(identity, spelling, role, identifier.comparisonKey)
          return identifier
        } catch (cause) {
          this.record(identity, spelling, `${role} ${JSON.stringify(spelling)}`, cause)

          // Rejected ordering keys stay internal. Final issue selection prevents a plan.
          return { spelling, comparisonKey: spelling }
        }
      },
    }
  }
}

/**
 * Validates every physical identifier in a canonical namespace.
 *
 * @param namespace - Canonical namespace whose identifiers are validated.
 * @param naming - Physical-name generation, validation, and uniqueness rules.
 */
function validateCanonicalNamespaceNames(
  namespace: CanonicalRelationIdentity['namespace'],
  naming: DialectNaming,
): void {
  for (const segment of namespace) {
    naming.validate(segment.identifier.spelling, `${segment.role} identifier`)
  }
}

/**
 * Validates the namespace and relation identifiers of a canonical identity.
 *
 * @param identity - Canonical relation identity to validate.
 * @param naming - Physical-name generation, validation, and uniqueness rules.
 */
function validateCanonicalRelationNames(
  identity: CanonicalRelationIdentity,
  naming: DialectNaming,
): void {
  validateCanonicalNamespaceNames(identity.namespace, naming)
  naming.validate(identity.relation.spelling, 'relation identifier')
}

/**
 * Compares canonical namespaces by role then comparison key. Canonical plan order is a
 * structural property of the plan, so it is derived here rather than from the identity
 * module a caller may no longer hold.
 *
 * @param left - First canonical namespace.
 * @param right - Second canonical namespace.
 */
function compareNamespaces(
  left: readonly CanonicalNamespaceSegment[],
  right: readonly CanonicalNamespaceSegment[],
): number {
  const length = Math.min(left.length, right.length)

  for (let index = 0; index < length; index++) {
    const role = compareCodeUnits(left[index].role, right[index].role)

    if (role !== 0) return role

    const identifier = compareCodeUnits(
      left[index].identifier.comparisonKey,
      right[index].identifier.comparisonKey,
    )

    if (identifier !== 0) return identifier
  }

  return left.length - right.length
}

/**
 * Compares namespace roles and comparison keys while ignoring the relation segment.
 *
 * @param left - First canonical namespace.
 * @param right - Second canonical namespace.
 */
function sameNamespace(
  left: CanonicalRelationIdentity['namespace'],
  right: CanonicalRelationIdentity['namespace'],
): boolean {
  return compareNamespaces(left, right) === 0
}

/**
 * Reads the namespace addressed by any structured target.
 *
 * @param target - Structured Migration Plan target.
 */
function targetNamespace(target: MigrationTarget): readonly CanonicalNamespaceSegment[] {
  return target.kind === 'namespace' ? target.namespace : target.relation.namespace
}

/**
 * Reads the relation member addressed by a structured target, if any.
 *
 * @param target - Structured Migration Plan target.
 */
function targetMember(target: MigrationTarget): CanonicalIdentifier | undefined {
  if (target.kind === 'column') return target.column
  if (target.kind === 'index') return target.index

  return undefined
}

/**
 * Projects a target into its ordered comparison keys, then its authored spellings.
 * Adapters that fold identifier case make distinct targets share comparison keys, so
 * spelling keeps canonical order total.
 *
 * @param target - Structured Migration Plan target.
 * @param field - Identifier field the tuple is built from.
 */
function targetTuple(
  target: MigrationTarget,
  field: 'comparisonKey' | 'spelling',
): readonly string[] {
  return [
    target.kind === 'namespace' ? '' : target.relation.relation[field],
    targetMember(target)?.[field] ?? '',
  ]
}

/**
 * Selects planning issues deterministically by relation, member, property, and message.
 *
 * @param left - First planning issue.
 * @param right - Second planning issue.
 * @param identities - Identity module used to compare issue targets.
 */
function comparePlanningIssues(
  left: PlanningIssue,
  right: PlanningIssue,
  identities: CanonicalRelationIdentityModule,
): number {
  const relation = identities.compare(left.identity, right.identity)

  if (relation !== 0) return relation

  const target = compareCodeUnits(left.target, right.target)

  if (target !== 0) return target

  return (
    ISSUE_PROPERTY_ORDER[left.property] - ISSUE_PROPERTY_ORDER[right.property] ||
    compareCodeUnits(left.message, right.message)
  )
}

/**
 * Orders desired table handles by their resolved canonical relation identities.
 *
 * @param left - First desired table handle.
 * @param right - Second desired table handle.
 * @param identities - Identity module used to resolve and compare handles.
 */
function compareTableHandles(
  left: TableHandle,
  right: TableHandle,
  identities: CanonicalRelationIdentityModule,
): number {
  const leftInfo = left.getTableMetadata()
  const rightInfo = right.getTableMetadata()
  return identities.compare(
    identities.resolve(leftInfo.relation),
    identities.resolve(rightInfo.relation),
  )
}

/**
 * Orders introspected tables by their explicit canonical relation identities.
 *
 * @param left - First catalog table.
 * @param right - Second catalog table.
 * @param identities - Identity module used to resolve and compare catalog tables.
 */
function compareCatalogTables(
  left: CatalogTable,
  right: CatalogTable,
  identities: CanonicalRelationIdentityModule,
): number {
  return identities.compare(left.identity, right.identity)
}

/**
 * Registers catalog tables by structured identity and records duplicate identities as
 * planning issues while retaining the first table.
 *
 * @param tables - Canonically ordered catalog tables to register.
 * @param issues - Mutable collection that receives duplicate-table issues.
 * @param identities - Identity module used for structured registration.
 */
function catalogTableMap(
  tables: readonly CatalogTable[],
  issues: PlanningIssue[],
  identities: CanonicalRelationIdentityModule,
) {
  const map = identities.createRegistry<CatalogTable>()

  for (const table of tables) {
    const identity = table.identity

    if (map.has(identity)) {
      issues.push({
        identity,
        target: '',
        property: 'duplicate_catalog_table',
        message: `Duplicate catalog table ${identities.format(identity)}`,
      })

      continue
    }

    map.set(identity, table)
  }

  return map
}

/**
 * Reports unsupported default drift when the catalog supplied complete default
 * information; returns undefined when values match or the catalog value is unknown.
 *
 * @param target - Structured diagnostic target for the column.
 * @param live - Introspected column definition.
 * @param desired - Desired column definition.
 */
function defaultMismatch(
  target: string,
  live: CatalogColumn,
  desired: LoweredDesiredColumn,
): string | undefined {
  if (live.defaultExpression === undefined) return

  const expected = desired.databaseDefault?.normalized ?? null

  if (live.defaultExpression !== expected) {
    return `Unsupported default change for ${target}`
  }
}

/**
 * Reports unsupported identity-generation drift when the catalog supplied that
 * property; returns undefined when values match or the property is unknown.
 *
 * @param target - Structured diagnostic target for the column.
 * @param live - Introspected column definition.
 * @param desired - Desired column definition.
 */
function identityMismatch(
  target: string,
  live: CatalogColumn,
  desired: LoweredDesiredColumn,
): string | undefined {
  if (live.identityGeneration === undefined) return

  const expected = desired.generated ?? (desired.autoIncrement ? 'byDefault' : null)

  if (live.identityGeneration !== expected) {
    return `Unsupported identity change for ${target}`
  }
}

/**
 * Orders structured targets by namespace, relation, then addressed member. Comparison
 * keys decide identity order; authored spellings then keep the order total for adapters
 * that fold identifier case.
 *
 * @param left - First structured target.
 * @param right - Second structured target.
 */
function compareMigrationTargets(left: MigrationTarget, right: MigrationTarget): number {
  const namespaces = [targetNamespace(left), targetNamespace(right)] as const
  return (
    compareNamespaces(...namespaces) ||
    compareStringArrays(
      targetTuple(left, 'comparisonKey'),
      targetTuple(right, 'comparisonKey'),
    ) ||
    compareStringArrays(
      namespaces[0].map((segment) => segment.identifier.spelling),
      namespaces[1].map((segment) => segment.identifier.spelling),
    ) ||
    compareStringArrays(targetTuple(left, 'spelling'), targetTuple(right, 'spelling'))
  )
}

/**
 * Orders plan steps by semantic phase, then by structured code-unit target order.
 *
 * @param left - First Migration Plan step.
 * @param right - Second Migration Plan step.
 */
function compareMigrationSteps(left: MigrationStep, right: MigrationStep): number {
  return (
    MIGRATION_PHASE[left.kind] - MIGRATION_PHASE[right.kind] ||
    compareMigrationTargets(left.target, right.target)
  )
}

/**
 * Adds deterministic issues for properties that the planner cannot change safely.
 *
 * @param identities - Canonical identity operations for the resolved namespace context.
 * @param identity - Canonical relation or physical-session identity used by this
 *   operation.
 * @param column - Authored or observed column metadata used for storage comparison.
 * @param current - Existing definition or resolved properties being compared with desired
 *   metadata.
 * @param issues - Mutable validation or capability issues collected before exposing a
 *   plan.
 */
function collectExistingColumnIssues(
  identities: CanonicalRelationIdentityModule,
  identity: CanonicalRelationIdentity,
  column: LoweredDesiredColumn,
  current: CatalogColumn,
  issues: PlanningIssue[],
) {
  const columnLabel = identities.format(identity, {
    role: 'column',
    spelling: column.identifier.spelling,
  })

  const defaultMessage = defaultMismatch(columnLabel, current, column)

  if (defaultMessage) {
    issues.push({
      identity,
      target: column.identifier.comparisonKey,
      property: 'default',
      message: defaultMessage,
    })
  }

  const identityMessage = identityMismatch(columnLabel, current, column)

  if (identityMessage) {
    issues.push({
      identity,
      target: column.identifier.comparisonKey,
      property: 'identity',
      message: identityMessage,
    })
  }
}

/**
 * Checks managed column defaults, generation, and opaque properties for unsupported
 * drift.
 */
function collectColumnPropertyIssues(
  desired: LoweredDesiredTable,
  liveColumns: Map<string, CatalogColumn>,
  identities: CanonicalRelationIdentityModule,
  identity: CanonicalRelationIdentity,
  issues: PlanningIssue[],
) {
  for (const column of desired.columns) {
    const current = liveColumns.get(column.identifier.comparisonKey)

    if (!current) continue

    collectExistingColumnIssues(identities, identity, column, current, issues)
  }
}

/**
 * Builds the structured target for a whole relation.
 *
 * @param relation - Canonical relation identity.
 */
function relationTarget(relation: CanonicalRelationIdentity): MigrationRelationTarget {
  return { kind: 'relation', relation }
}

/**
 * Indexes observed columns by canonical identity and reports duplicate names.
 *
 * @param live - Observed table or index definition to compare with desired metadata.
 * @param identity - Canonical relation or physical-session identity used by this
 *   operation.
 * @param identities - Canonical identity operations for the resolved namespace context.
 * @param issues - Mutable validation or capability issues collected before exposing a
 *   plan.
 *
 * @returns Observed columns indexed by canonical identity, with duplicate-name issues
 *   retained.
 */
function collectLiveColumnNames(
  live: CatalogTable,
  identity: CanonicalRelationIdentity,
  identities: CanonicalRelationIdentityModule,
  issues: PlanningIssue[],
) {
  const liveColumns = new Map<string, CatalogColumn>()

  const orderedLiveColumns = live.columns
    .map((column) => ({
      column,
      identifier: memberIdentifier(identity, 'column', column.name, identities),
    }))
    .sort(
      (left, right) =>
        compareCodeUnits(left.identifier.comparisonKey, right.identifier.comparisonKey) ||
        compareCodeUnits(left.identifier.spelling, right.identifier.spelling),
    )

  for (const { column, identifier } of orderedLiveColumns) {
    const key = identifier.comparisonKey

    if (liveColumns.has(key)) {
      issues.push({
        identity,
        target: key,
        property: 'duplicate_catalog_column',
        message: `Duplicate catalog column ${identities.format(identity, {
          role: 'column',
          spelling: column.name,
        })}`,
      })

      continue
    }

    liveColumns.set(key, column)
  }

  return liveColumns
}

/**
 * Adds deterministic issues for managed properties that cannot yet be migrated safely.
 * Undefined catalog properties are treated as unavailable rather than as drift.
 *
 * @param live - Introspected table definition.
 * @param desired - Dialect-lowered desired table definition.
 * @param shape - Ownership shape controlling whether extra objects are drift.
 * @param issues - Mutable collection that receives unsupported-drift issues.
 * @param identities - Identity module used for comparison and diagnostics.
 */
function collectManagedPropertyIssues(
  live: CatalogTable,
  desired: LoweredDesiredTable,
  shape: 'complete' | 'additive',
  issues: PlanningIssue[],
  identities: CanonicalRelationIdentityModule,
): void {
  const identity = live.identity
  const liveColumns = collectLiveColumnNames(live, identity, identities, issues)

  collectColumnPropertyIssues(desired, liveColumns, identities, identity, issues)

  collectConstraintIssues({ live, desired, shape, issues, identities, liveColumns })
}

/**
 * Builds the structured target for one relation column.
 *
 * @param relation - Canonical relation identity.
 * @param column - Column spelling.
 * @param identities - Identity module used to canonicalize the column identifier.
 */
function columnTarget(
  relation: CanonicalRelationIdentity,
  column: string,
  identities: CanonicalRelationIdentityModule,
): MigrationColumnTarget {
  return {
    kind: 'column',
    relation,
    column: memberIdentifier(relation, 'column', column, identities),
  }
}

type PlannedMigration = {
  /** Observed cleanup targets remain separate from desired index creation intent. */
  indexRepairs?: readonly IndexRepair[]
  plan: MigrationPlan
  profile: MigrationSemanticProfile
  identities: CanonicalRelationIdentityModule
  desiredTables: CanonicalRelationRegistry<LoweredDesiredTable>
  planningCatalog: PlanningCatalog
  /** Full observed facts retained for dialect lowering and preservation checks. */
  originalCatalogSnapshot?: CatalogSnapshot
  catalogSnapshot: CatalogSnapshot
}

/** Validates authored relation, column, and reference names before lowering. */
function validateDesiredNames(
  schemas: readonly TableHandle[],
  identities: CanonicalRelationIdentityModule,
  naming: DialectNaming,
): void {
  /**
   * Validates physical identifiers introduced by a foreign-key reference.
   *
   * @param value - Runtime value to validate, normalize, or map.
   */
  function validateReferenceName(value: AnySchema | undefined): void {
    if (value?.kind !== 'schema') return

    const reference = getReferenceMetadata(value)

    if (!reference) return

    validateCanonicalRelationNames(identities.resolve(reference.target.relation), naming)
    naming.validate(reference.target.column, 'referenced column name')
  }

  for (const handle of schemas) {
    const metadata = handle.getTableMetadata()
    validateCanonicalRelationNames(identities.resolve(metadata.relation), naming)

    for (const value of Object.values(handle.getSchema().entries)) {
      validateReferenceName(value)
    }
  }
}

type ExistingColumnReconciliation = ConstraintReservations &
  Readonly<{
    live: CatalogTable
    desired: LoweredDesiredTable
    identity: CanonicalRelationIdentity
    shape: 'complete' | 'additive'
    steps: MigrationStep[]
    deferredForeignKeys: Extract<MigrationStep, { kind: 'add_foreign_key' }>[]
    planning: MigrationPlanningContext
    identities: CanonicalRelationIdentityModule
  }>

/** Adds drops for catalog columns outside a complete desired relation shape. */
function appendDroppedColumns(
  live: CatalogTable,
  desired: LoweredDesiredTable,
  shape: 'complete' | 'additive',
  identity: CanonicalRelationIdentity,
  steps: MigrationStep[],
  identities: CanonicalRelationIdentityModule,
): void {
  if (shape !== 'complete') return

  const desiredNames = new Set(
    desired.columns.map((column) => column.identifier.comparisonKey),
  )

  for (const liveColumn of live.columns) {
    if (desiredNames.has(identities.member('column', liveColumn.name).comparisonKey)) {
      continue
    }

    steps.push({
      kind: 'drop_column',
      target: columnTarget(identity, liveColumn.name, identities),
    })
  }
}

type DroppedTablePlanning = Readonly<{
  catalogTables: readonly CatalogTable[]
  registered: CanonicalRelationRegistry<TableHandle>
  ownership: ReturnType<typeof resolveMigrationOwnership>
  steps: MigrationStep[]
  issues: PlanningIssue[]
  identities: CanonicalRelationIdentityModule
}>

/** Adds drops for owned catalog relations absent from the desired schema. */
function appendDroppedTables({
  catalogTables,
  registered,
  ownership,
  steps,
  issues,
  identities,
}: DroppedTablePlanning): void {
  for (const live of catalogTables) {
    const identity = live.identity

    if (registered.has(identity)) continue

    if (!ownership.isAbsent(identity) && !ownership.ownsNamespace(identity.namespace)) {
      continue
    }

    if (live.opaqueObjects.length > 0) {
      issues.push({
        identity,
        target: '',
        property: 'opaque_catalog_object',
        message: `Cannot drop '${identities.format(identity)}' while it contains opaque catalog objects: ${live.opaqueObjects.join(', ')}`,
      })

      continue
    }

    steps.push({ kind: 'drop_table', target: relationTarget(identity) })
  }
}

type CreatedTablePlanning = ConstraintReservations &
  Readonly<{
    name: string
    desired: LoweredDesiredTable
    indexes: readonly DesiredIndex[]
    identity: CanonicalRelationIdentity
    ensuredNamespaces: (readonly CanonicalNamespaceSegment[])[]
    steps: MigrationStep[]
    deferredForeignKeys: Extract<MigrationStep, { kind: 'add_foreign_key' }>[]
    physicalNames: ReturnType<DialectNaming['createRegistry']>
    naming: DialectNaming
    identities: CanonicalRelationIdentityModule
  }>

type DesiredTablePreparation = Readonly<{
  planning: MigrationPlanningContext
  handle: TableHandle
  registered: CanonicalRelationRegistry<TableHandle>
  existing: CanonicalRelationRegistry<CatalogTable>
  desiredTables: CanonicalRelationRegistry<LoweredDesiredTable>
  ownership: ReturnType<typeof resolveMigrationOwnership>
  issues: PlanningIssue[]
  naming: DialectNaming
  identities: CanonicalRelationIdentityModule
}>

type PreparedDesiredTable = Readonly<{
  info: ReturnType<TableHandle['getTableMetadata']>
  identity: CanonicalRelationIdentity
  live: CatalogTable | undefined
  desired: LoweredDesiredTable
  indexes: readonly DesiredIndex[]
  shape: 'complete' | 'additive'
}>

/**
 * Adds constraints and indexes after reserving a new relation's physical names.
 *
 * @param input - Created constraint planning inputs and shared accumulators.
 */
function appendCreatedConstraintsAndIndexes(input: CreatedTablePlanning) {
  const {
    desired,
    reserveUniqueConstraint,
    identity,
    indexes,
    physicalNames,
    identities,
    steps,
    reserveForeignKey,
    deferredForeignKeys,
  } = input

  for (const column of desired.columns.filter((column) => column.unique)) {
    reserveUniqueConstraint(identity, column.identifier.spelling)
  }

  for (const index of indexes)
    appendIndexCreation({ physicalNames, identity, identities, steps }, index)

  for (const column of desired.columns) {
    if (!column.reference) continue

    reserveForeignKey(identity, column.identifier.spelling, column.reference)

    deferredForeignKeys.push({
      kind: 'add_foreign_key',
      target: { kind: 'column', relation: identity, column: column.identifier },
      references: structuredReference(column.reference),
    })
  }
}

/** Adds all steps and physical-name reservations for one absent desired relation. */
function appendCreatedTable(input: CreatedTablePlanning): void {
  const {
    name,
    desired,
    identity,
    ensuredNamespaces,
    steps,
    physicalNames,
    naming,
    identities,
  } = input

  if (
    !ensuredNamespaces.some((existing) => sameNamespace(existing, identity.namespace))
  ) {
    steps.push({
      kind: 'ensure_namespace',
      target: { kind: 'namespace', namespace: identity.namespace },
    })

    ensuredNamespaces.push(identity.namespace)
  }

  steps.push({ kind: 'create_table', target: relationTarget(identity) })

  physicalNames.reserve({
    kind: 'relation',
    owner: identity,
    name,
    token: `relation:${identities.format(identity)}`,
    description: `desired relation ${identities.format(identity)}`,
  })

  reserveCreatedPrimaryKey(naming, identity, desired, identities, physicalNames)

  appendCreatedConstraintsAndIndexes(input)
}

/**
 * Validates desired column identifiers under the selected dialect's naming rules.
 *
 * @param desired - Lowered desired table or schema metadata used for comparison.
 * @param naming - Physical-name generation, validation, and uniqueness rules.
 */
function validateDesiredColumnNames(
  desired: LoweredDesiredTable,
  naming: Readonly<{
    generate(seed: PhysicalNameSeed): string
    validate(name: string, description: string): void
    createRegistry(): PhysicalNameRegistry
  }>,
) {
  for (const column of desired.columns) {
    naming.validate(column.identifier.spelling, 'column name')

    if (column.reference) {
      validateCanonicalRelationNames(column.reference.relation, naming)
      naming.validate(column.reference.column.spelling, 'referenced column name')
    }
  }
}

/** Adds missing namespace steps for every completely owned namespace. */
function appendOwnedNamespaces(
  ownership: ReturnType<typeof resolveMigrationOwnership>,
  ensuredNamespaces: (readonly CanonicalNamespaceSegment[])[],
  steps: MigrationStep[],
): void {
  for (const namespace of ownership.completeNamespaces) {
    if (ensuredNamespaces.some((existing) => sameNamespace(existing, namespace))) {
      continue
    }

    steps.push({ kind: 'ensure_namespace', target: { kind: 'namespace', namespace } })
    ensuredNamespaces.push(namespace)
  }
}

/** Selects the first canonical planning issue before exposing a plan. */
function assertPlanningIssues(
  issues: PlanningIssue[],
  identities: CanonicalRelationIdentityModule,
): void {
  const issue = issues
    .sort((left, right) => comparePlanningIssues(left, right, identities))
    .at(0)

  if (issue)
    throw new MigrationError({
      message: issue.message,
      ...(issue.cause === undefined ? {} : { cause: issue.cause }),
    })
}

/** Sorts the completed Migration Plan and attaches its resolved Semantic Profile. */
function completeMigrationPlan(
  steps: MigrationStep[],
  planning: MigrationPlanningContext,
  catalog: CatalogSnapshot,
  registrationDefault: readonly NamespaceIdentifierInput[] | undefined,
  identities: CanonicalRelationIdentityModule,
  desiredTables: CanonicalRelationRegistry<LoweredDesiredTable>,
  planningCatalog: PlanningCatalog,
  schemas: readonly TableHandle[],
): PlannedMigration {
  return {
    plan: { steps: steps.sort(compareMigrationSteps) },
    profile: {
      ...(planning.columnNames
        ? {
            columnNamesFingerprint: columnNamesFingerprint(
              schemas,
              identities,
              planning.columnNames,
            ),
          }
        : {}),
      identityAdapter: planning.identity.id,
      namespaceContext: catalog.namespaceContext,
      ...(registrationDefault === undefined ? {} : { registrationDefault }),
    },
    identities,
    desiredTables,
    planningCatalog,
    catalogSnapshot: catalog,
  }
}

/**
 * Indexes lowered desired tables by canonical relation identity.
 *
 * @param sortedSchemas - Desired schema handles in the expected canonical order.
 * @param identities - Canonical identity operations for the resolved namespace context.
 * @param planning - Selected identity, naming, and schema semantics for Migration Plan
 *   construction.
 *
 * @returns Desired table registrations indexed under canonical relation identity.
 */
function registerLoweredTables(
  sortedSchemas: TableHandle[],
  identities: CanonicalRelationIdentityModule,
  planning: MigrationPlanningContext,
  forRelation: (identity: CanonicalRelationIdentity) => CanonicalRelationIdentityModule,
  issues: PlanningIssue[],
) {
  let lowered: LoweredDesiredSchema
  try {
    lowered = lowerDesiredSchema(
      sortedSchemas,
      identities,
      planning.schema,
      forRelation,
      planning.columnNames,
    )
  } catch (cause) {
    if (isErrorTag(cause, 'MigrationError') && !cause.defect)
      assertPlanningIssues(issues, identities)

    throw cause
  }

  const desiredTables = identities.createRegistry<LoweredDesiredTable>()
  for (const table of lowered.tables) desiredTables.set(table.identity, table)
  return { desiredTables, lowered }
}

/** Preserves authored ownership errors and normalizes schema failures during planning. */
function migrationPlanningError(cause: unknown): unknown {
  if (
    isErrorTag(cause, 'SchemaError') &&
    !(cause instanceof MigrationOwnershipSchemaError)
  )
    return new MigrationError({
      message: `Migration planning failed: ${cause.message}`,
      cause,
    })

  return cause
}

type DesiredTableReconciliation = ConstraintReservations & {
  indexRepairs: IndexRepair[]
  names: RankedNames
  sortedSchemas: TableHandle[]
  registered: CanonicalRelationRegistry<TableHandle>
  existing: CanonicalRelationRegistry<CatalogTable>
  desiredTables: CanonicalRelationRegistry<LoweredDesiredTable>
  ownership: ResolvedMigrationOwnership
  issues: PlanningIssue[]
  naming: DialectNaming
  identities: CanonicalRelationIdentityModule
  ensuredSchemas: CanonicalRelationIdentity['namespace'][]
  steps: MigrationStep[]
  deferredForeignKeys: Extract<MigrationStep, { kind: 'add_foreign_key' }>[]
  physicalNames: PhysicalNameRegistry
  planning: MigrationPlanningContext
}

type DesiredColumnReconciliation = {
  desired: LoweredDesiredTable
  liveColumns: Map<string, CatalogColumn>
  appendMissingColumn: (desiredColumn: LoweredDesiredColumn) => void
  identities: CanonicalRelationIdentityModule
  identity: CanonicalRelationIdentity
  planning: MigrationPlanningContext
  steps: MigrationStep[]
}

type MissingColumnPlanning = ConstraintReservations & {
  desiredColumn: LoweredDesiredColumn
  identity: CanonicalRelationIdentity
  deferredForeignKeys: Extract<MigrationStep, { kind: 'add_foreign_key' }>[]
  steps: MigrationStep[]
}

type MigrationPlanningState = DesiredTableReconciliation & {
  planningCatalog: PlanningCatalog
  sortedCatalogTables: CatalogTable[]
}

/** Validates catalog members even when reconciliation does not address them. */
function validateCatalogNames(
  sortedCatalogTables: readonly CatalogTable[],
  names: RankedNames,
) {
  for (const table of sortedCatalogTables) {
    const scoped = names.identitiesFor(table.identity)

    validateCanonicalRelationNames(table.identity, names.namingFor(table.identity))

    for (const column of table.columns) scoped.member('column', column.name)

    for (const index of table.indexes) {
      scoped.member('index', index.name)
      index.columns.forEach((column) => scoped.member('column', column))
    }

    for (const key of [
      table.primaryKey,
      ...table.uniqueConstraints,
      ...table.foreignKeys,
    ]) {
      key?.columns.forEach((column) => scoped.member('column', column))
    }
  }
}

/**
 * Validates catalog coverage and ownership before schema comparisons start.
 *
 * @param schemas - Registered table handles defining the desired schema.
 * @param ownershipDeclarations - Authored declarations of relation and namespace
 *   migration authority.
 * @param identities - Canonical identity operations for the resolved namespace context.
 * @param catalog - Observed catalog evidence used for desired-schema comparison.
 * @param desiredTables - Desired tables indexed by canonical relation identity.
 * @param lowered - Desired schema after dialect-specific storage resolution.
 * @param issues - Mutable validation or capability issues collected before exposing a
 *   plan.
 *
 * @returns Validated planning catalog and resolved migration ownership.
 */
function resolvePlanningCatalog(
  schemas: readonly TableHandle[],
  ownershipDeclarations: readonly MigrationOwnershipDeclaration[],
  identities: CanonicalRelationIdentityModule,
  catalog: CatalogSnapshot,
  desiredTables: CanonicalRelationRegistry<LoweredDesiredTable>,
  lowered: LoweredDesiredSchema,
  issues: PlanningIssue[],
  forRelation: (identity: CanonicalRelationIdentity) => CanonicalRelationIdentityModule,
) {
  const ownership = resolveMigrationOwnership(schemas, ownershipDeclarations, identities)
  const planningCatalog = catalogForPlanning(
    catalog,
    identities,
    desiredTables,
    lowered.tables.map(({ identity }) => identity),
    ownership,
    forRelation,
  )

  const sortedCatalogTables = [...planningCatalog.tables].sort((left, right) =>
    compareCatalogTables(left, right, identities),
  )

  const existing = catalogTableMap(sortedCatalogTables, issues, identities)
  return { planningCatalog, ownership, sortedCatalogTables, existing }
}

/**
 * Requires observed type and nullability facts before planning a column change.
 *
 * @param current - Existing definition or resolved properties being compared with desired
 *   metadata.
 * @param columnLabel - Formatted column identity used in diagnostics.
 *
 * @returns Observed physical type and nullability facts; incomplete evidence throws.
 */
function requireColumnProperties(
  current: CatalogColumn,
  columnLabel: string,
): { dataType: string; isNullable: boolean } {
  if (current.dataType === undefined) {
    throw new MigrationError({
      message: `Cannot plan desired-table column ${columnLabel}: catalog data type is unresolved`,
    })
  }

  if (current.isNullable === undefined) {
    throw new MigrationError({
      message: `Cannot plan desired-table column ${columnLabel}: catalog nullability is unresolved`,
    })
  }

  return { dataType: current.dataType, isNullable: current.isNullable }
}

/**
 * Adds supported physical-type and nullability changes for an existing column.
 *
 * @param input - Desired column reconciliation inputs and shared accumulators.
 * @param desiredColumn - Lowered desired storage and reference metadata for one column.
 * @param current - Existing definition or resolved properties being compared with desired
 *   metadata.
 */
function appendColumnAlterations(
  input: DesiredColumnReconciliation,
  desiredColumn: LoweredDesiredColumn,
  current: { dataType: string; isNullable: boolean },
): void {
  const { planning, steps, identity } = input
  const desiredType = planning.schema.normalizeDataType(desiredColumn.dataType)
  const currentType = planning.schema.normalizeDataType(current.dataType)

  if (desiredType !== currentType) {
    steps.push({
      kind: 'alter_column_type',
      target: {
        kind: 'column',
        relation: identity,
        column: desiredColumn.identifier,
      },
      dataType: desiredColumn.dataType,
    })
  }

  if (desiredColumn.notNull && current.isNullable) {
    steps.push({
      kind: 'set_not_null',
      target: {
        kind: 'column',
        relation: identity,
        column: desiredColumn.identifier,
      },
    })
  } else if (!desiredColumn.notNull && !current.isNullable) {
    steps.push({
      kind: 'drop_not_null',
      target: {
        kind: 'column',
        relation: identity,
        column: desiredColumn.identifier,
      },
    })
  }
}

/**
 * Adds a missing column or compares its observed type and nullability.
 *
 * @param input - Desired column reconciliation inputs and shared accumulators.
 * @param desiredColumn - Lowered desired storage and reference metadata for one column.
 */
function reconcileDesiredColumn(
  input: DesiredColumnReconciliation,
  desiredColumn: LoweredDesiredColumn,
): void {
  const { liveColumns, appendMissingColumn, identities, identity } = input
  const current = liveColumns.get(desiredColumn.identifier.comparisonKey)

  if (!current) {
    appendMissingColumn(desiredColumn)
    return
  }

  const columnLabel = identities.format(identity, {
    role: 'column',
    spelling: desiredColumn.identifier.spelling,
  })

  const properties = requireColumnProperties(current, columnLabel)
  appendColumnAlterations(input, desiredColumn, properties)
}

/** Compares each desired column against the existing relation's canonical column map. */
function reconcileDesiredColumns(input: DesiredColumnReconciliation) {
  for (const column of input.desired.columns) reconcileDesiredColumn(input, column)
}

/**
 * Reserves and defers a new column's foreign key until its target relation exists.
 *
 * @param input - Missing column planning inputs and shared accumulators.
 */
function appendMissingForeignKey(input: MissingColumnPlanning) {
  const { desiredColumn, reserveForeignKey, identity, deferredForeignKeys } = input

  if (desiredColumn.reference) {
    reserveForeignKey(
      identity,
      desiredColumn.identifier.spelling,
      desiredColumn.reference,
    )

    deferredForeignKeys.push({
      kind: 'add_foreign_key',
      target: {
        kind: 'column',
        relation: identity,
        column: desiredColumn.identifier,
      },
      references: structuredReference(desiredColumn.reference),
    })
  }
}

/**
 * Adds a missing column and reserves its column-owned constraint names.
 *
 * @param input - Missing column planning inputs and shared accumulators.
 */
function appendDesiredColumn(input: MissingColumnPlanning) {
  const { desiredColumn, identity, steps, reserveUniqueConstraint } = input

  appendMissingForeignKey(input)

  steps.push({
    kind: 'add_column',
    target: {
      kind: 'column',
      relation: identity,
      column: desiredColumn.identifier,
    },
    dataType: desiredColumn.dataType,
    notNull: desiredColumn.notNull,
    ...(desiredColumn.unique ? { unique: true } : {}),
    ...(desiredColumn.databaseDefault !== undefined
      ? { databaseDefault: desiredColumn.databaseDefault }
      : {}),
    ...(desiredColumn.generated ? { generated: desiredColumn.generated } : {}),
    ...(desiredColumn.autoIncrement ? { autoIncrement: true } : {}),
  })

  if (desiredColumn.unique)
    reserveUniqueConstraint(identity, desiredColumn.identifier.spelling)
}

/** Reconciles columns and their column-owned constraints for one existing relation. */
function reconcileExistingColumns(input: ExistingColumnReconciliation): void {
  const { live, desired, identity, shape, steps, identities } = input

  const liveColumns = new Map(
    live.columns.map((column) => [
      identities.member('column', column.name).comparisonKey,
      column,
    ]),
  )

  /** Appends a column addition and defers its foreign key until relations exist. */
  function appendMissingColumn(desiredColumn: LoweredDesiredColumn): void {
    appendDesiredColumn({ ...input, desiredColumn })
  }

  reconcileDesiredColumns({ ...input, liveColumns, appendMissingColumn })

  appendDroppedColumns(live, desired, shape, identity, steps, identities)

  appendMissingColumnConstraints({ ...input, liveColumns })
}

/**
 * Initializes physical-name reservations and namespace steps before desired relations are
 * planned.
 *
 * @param planningCatalog - Validated catalog fields used by Migration Plan construction.
 * @param naming - Physical-name generation, validation, and uniqueness rules.
 * @param identities - Canonical identity operations for the resolved namespace context.
 * @param ownership - Resolved migration authority for relations, absences, and complete
 *   namespaces.
 * @param sortedCatalogTables - Catalog relations in the expected canonical fixture order.
 * @param steps - Mutable Migration Plan steps accumulated before canonical ordering.
 *
 * @returns Physical-name reservations and namespace steps before desired relations are
 *   planned.
 */
function createPlanningReservations(
  planningCatalog: PlanningCatalog,
  naming: DialectNaming,
  identities: CanonicalRelationIdentityModule,
  ownership: ResolvedMigrationOwnership,
  sortedCatalogTables: CatalogTable[],
  steps: MigrationStep[],
  names: RankedNames,
) {
  const ensuredSchemas = [...planningCatalog.namespaces]
  const registered = identities.createRegistry<TableHandle>()
  const physicalNames = naming.createRegistry()

  for (const identity of [...ownership.explicitRelations, ...ownership.absentRelations]) {
    validateCanonicalRelationNames(identity, names.namingFor(identity))
  }

  for (const namespace of ownership.completeNamespaces) {
    const identity = { namespace, relation: { spelling: '', comparisonKey: '' } }
    validateCanonicalNamespaceNames(namespace, names.namingFor(identity))
  }

  reservePlanningCatalogNames(
    planningCatalog,
    sortedCatalogTables,
    identities,
    physicalNames,
    names.identitiesFor,
  )

  appendOwnedNamespaces(ownership, ensuredSchemas, steps)
  const { reserveForeignKey, reserveUniqueConstraint } = createDesiredNameReservations(
    naming,
    physicalNames,
    identities,
  )

  return {
    ensuredSchemas,
    registered,
    physicalNames,
    reserveForeignKey,
    reserveUniqueConstraint,
  }
}

/**
 * Resolves canonical identities and orders the authored schema for deterministic
 * planning.
 *
 * @param schemas - Registered table handles defining the desired schema.
 * @param catalog - Observed catalog evidence used for desired-schema comparison.
 * @param planning - Selected identity, naming, and schema semantics for Migration Plan
 *   construction.
 * @param registrationDefault - Explicit namespace default used before the session's
 *   writable default.
 *
 * @returns Canonical identities and orders the authored schema for deterministic
 *   planning.
 */
function initializeDesiredPlanning(
  schemas: readonly TableHandle[],
  catalog: CatalogSnapshot,
  planning: MigrationPlanningContext,
  registrationDefault: readonly NamespaceIdentifierInput[] | undefined,
) {
  const originalIdentities = planning.identity.create({
    context: catalog.namespaceContext,
    ...(registrationDefault === undefined ? {} : { registrationDefault }),
  })

  const steps: MigrationStep[] = []
  const deferredForeignKeys: Extract<MigrationStep, { kind: 'add_foreign_key' }>[] = []
  const issues: PlanningIssue[] = []
  const names = new RankedNames(
    originalIdentities,
    planning.naming,
    issues,
    registrationDefault ?? catalog.namespaceContext.writableDefault,
  )

  const identities = names.identities
  const sortedSchemas = [...schemas].sort((left, right) =>
    compareTableHandles(left, right, identities),
  )

  for (const handle of sortedSchemas) {
    const identity = identities.resolve(handle.getTableMetadata().relation)
    validateDesiredNames(
      [handle],
      names.identitiesFor(identity),
      names.namingFor(identity),
    )
  }

  const { desiredTables, lowered } = registerLoweredTables(
    sortedSchemas,
    identities,
    planning,
    names.identitiesFor,
    issues,
  )

  return {
    names,
    identities,
    steps,
    deferredForeignKeys,
    issues,
    sortedSchemas,
    naming: names.naming,
    desiredTables,
    lowered,
  }
}

/**
 * Resolves desired schema, catalog evidence, ownership, and shared planning accumulators.
 *
 * @param schemas - Registered table handles defining the desired schema.
 * @param catalog - Observed catalog evidence used for desired-schema comparison.
 * @param planning - Selected identity, naming, and schema semantics for Migration Plan
 *   construction.
 * @param registrationDefault - Explicit namespace default used before the session's
 *   writable default.
 * @param ownershipDeclarations - Authored declarations of relation and namespace
 *   migration authority.
 *
 * @returns Desired schema, catalog evidence, ownership, and shared planning accumulators.
 */
function createPlanningState(
  schemas: readonly TableHandle[],
  catalog: CatalogSnapshot,
  planning: MigrationPlanningContext,
  registrationDefault?: readonly NamespaceIdentifierInput[],
  ownershipDeclarations: readonly MigrationOwnershipDeclaration[] = [],
): MigrationPlanningState {
  const { lowered, ...desiredState } = initializeDesiredPlanning(
    schemas,
    catalog,
    planning,
    registrationDefault,
  )

  const { identities, desiredTables, issues, naming, steps } = desiredState
  const catalogState = resolvePlanningCatalog(
    schemas,
    ownershipDeclarations,
    identities,
    catalog,
    desiredTables,
    lowered,
    issues,
    desiredState.names.identitiesFor,
  )

  const { planningCatalog, ownership, sortedCatalogTables } = catalogState
  validateCatalogNames(sortedCatalogTables, desiredState.names)
  const reservations = createPlanningReservations(
    planningCatalog,
    naming,
    identities,
    ownership,
    sortedCatalogTables,
    steps,
    desiredState.names,
  )

  return { ...desiredState, ...catalogState, ...reservations, planning, indexRepairs: [] }
}

/**
 * Registers a relation and records duplicate handles or missing lowered schema evidence.
 *
 * @param registered - Registered table handles indexed by canonical relation identity.
 * @param identity - Canonical relation or physical-session identity used by this
 *   operation.
 * @param handle - Table handle whose schema and relation metadata are required.
 * @param desiredTables - Desired tables indexed by canonical relation identity.
 * @param identities - Canonical identity operations for the resolved namespace context.
 * @param issues - Mutable validation or capability issues collected before exposing a
 *   plan.
 *
 * @returns The registered lowered desired table, or undefined after recording missing
 *   evidence.
 */
function requireRegisteredDesiredTable(
  registered: CanonicalRelationRegistry<TableHandle>,
  identity: CanonicalRelationIdentity,
  handle: TableHandle,
  desiredTables: CanonicalRelationRegistry<LoweredDesiredTable>,
  identities: CanonicalRelationIdentityModule,
  issues: PlanningIssue[],
) {
  if (registered.has(identity)) {
    issues.push({
      identity,
      target: '',
      property: 'duplicate_registered_table',
      message: `Duplicate registered table ${identities.format(identity)}`,
    })
  }

  registered.set(identity, handle)
  const desired = desiredTables.get(identity)

  if (!desired) {
    issues.push({
      identity,
      target: '',
      property: 'invalid_desired_table',
      message: `Invalid desired table ${identities.format(identity)}`,
    })

    return undefined
  }

  return desired
}

/** Resolves and validates one desired relation before plan steps are produced. */
function prepareDesiredTable({
  planning,
  handle,
  registered,
  existing,
  desiredTables,
  ownership,
  issues,
  naming,
  identities,
}: DesiredTablePreparation): PreparedDesiredTable | undefined {
  const info = handle.getTableMetadata()
  const identity = identities.resolve(info.relation)

  const desired = requireRegisteredDesiredTable(
    registered,
    identity,
    handle,
    desiredTables,
    identities,
    issues,
  )

  if (!desired) return undefined

  validateCanonicalRelationNames(identity, naming)

  validateDesiredColumnNames(desired, naming)

  const indexes = desiredIndexes(
    handle,
    identity,
    naming,
    identities,
    planning.columnNames,
  )

  validateDesiredIndexes(indexes, identities, identity, naming)

  return {
    info,
    identity,
    live: existing.get(identity),
    desired,
    indexes,
    shape: ownership.relationShape(identity) ?? 'complete',
  }
}

/** Opaque evidence guards destructive changes across column and index reconciliation. */
function collectOpaqueObjectIssues(
  live: CatalogTable,
  identity: CanonicalRelationIdentity,
  identities: CanonicalRelationIdentityModule,
  steps: readonly MigrationStep[],
  relationStepStart: number,
  issues: PlanningIssue[],
): void {
  if (
    live.opaqueObjects.length > 0 &&
    steps
      .slice(relationStepStart)
      .some(
        (step) =>
          step.kind === 'alter_column_type' ||
          step.kind === 'drop_column' ||
          step.kind === 'drop_index',
      )
  ) {
    issues.push({
      identity,
      target: '',
      property: 'opaque_catalog_object',
      message: `Cannot destructively change '${identities.format(identity)}' while it contains opaque catalog objects: ${live.opaqueObjects.join(', ')}`,
    })
  }
}

/**
 * Validates one desired relation and plans its creation or reconciliation.
 *
 * @param handle - Table handle whose schema and relation metadata are required.
 * @param input - Desired table reconciliation inputs and shared accumulators.
 */
function reconcileDesiredTable(
  handle: TableHandle,
  input: DesiredTableReconciliation,
): void {
  const identityForNames = input.identities.resolve(handle.getTableMetadata().relation)
  input = {
    ...input,
    identities: input.names.identitiesFor(identityForNames),
    naming: input.names.namingFor(identityForNames),
  }
  const { issues, identities, ensuredSchemas, steps } = input
  const prepared = prepareDesiredTable({ ...input, handle })

  if (!prepared) return

  const { info, identity, live, desired: createAst, indexes, shape } = prepared

  if (!live) {
    appendCreatedTable({
      ...input,
      name: info.name,
      desired: createAst,
      indexes,
      identity,
      ensuredNamespaces: ensuredSchemas,
    })

    return
  }

  const relationStepStart = steps.length
  collectManagedPropertyIssues(live, createAst, shape, issues, identities)
  reconcileExistingColumns({ ...input, live, desired: createAst, identity, shape })

  reconcileIndexes(
    {
      identity,
      identities,
      shape,
      steps,
      issues,
      physicalNames: input.physicalNames,
      indexRepairs: input.indexRepairs,
    },
    indexes,
    live.indexes,
  )

  collectOpaqueObjectIssues(live, identity, identities, steps, relationStepStart, issues)
}

/** Appends schema changes for each registered desired relation. */
function reconcileDesiredTables(input: DesiredTableReconciliation) {
  for (const handle of input.sortedSchemas) reconcileDesiredTable(handle, input)
}

/**
 * Reconciles desired tables with an introspected catalog into one canonical plan.
 *
 * @param schemas - Registered desired table handles.
 * @param catalog - Introspected catalog snapshot and namespace context.
 * @param planning - Selected member's bound planning semantics.
 * @param registrationDefault - Optional namespace for registrations that omit one.
 * @param ownershipDeclarations - Explicit relation and namespace authority declarations.
 */
function buildMigrationPlan(
  schemas: readonly TableHandle[],
  catalog: CatalogSnapshot,
  planning: MigrationPlanningContext,
  registrationDefault?: readonly NamespaceIdentifierInput[],
  ownershipDeclarations: readonly MigrationOwnershipDeclaration[] = [],
): PlannedMigration {
  const state = createPlanningState(
    schemas,
    catalog,
    planning,
    registrationDefault,
    ownershipDeclarations,
  )

  reconcileDesiredTables(state)
  state.steps.push(...state.deferredForeignKeys)
  appendDroppedTables({ ...state, catalogTables: state.sortedCatalogTables })
  assertPlanningIssues(state.issues, state.identities)
  const planned = completeMigrationPlan(
    state.steps,
    planning,
    catalog,
    registrationDefault,
    state.names.originalIdentity,
    state.desiredTables,
    state.planningCatalog,
    schemas,
  )

  return { ...planned, indexRepairs: state.indexRepairs }
}

/**
 * Constructs a Migration Plan from registered tables and a catalog snapshot.
 * This interface is synchronous and performs no database operations.
 *
 * @example
 *   const planning = selectedMigration.planning
 *   const { plan } = planMigration([Users], observedCatalog, planning)
 *
 * @param schemas - Registered desired table handles.
 * @param catalog - Introspected catalog snapshot and namespace context.
 * @param planning - Selected member's bound planning semantics.
 * @param options - Migration registration options.
 *
 * @returns The semantic plan and its reusable identity and lowered-table registries.
 *
 * @throws {MigrationError} When identity resolution, desired lowering, or reconciliation
 *   fails, including unsupported schema drift.
 */
function planMigration(
  schemas: readonly TableHandle[],
  catalog: CatalogSnapshot,
  planning: MigrationPlanningContext,
  options: {
    registrationDefault?: readonly NamespaceIdentifierInput[]
    migrationOwnership?: readonly MigrationOwnershipDeclaration[]
    renames?: readonly MigrationColumnRename[]
  } = {},
): PlannedMigration {
  try {
    const projected = projectColumnRenames(schemas, catalog, planning, options)
    const planned = buildMigrationPlan(
      schemas,
      projected.catalog,
      planning,
      options.registrationDefault,
      options.migrationOwnership ?? [],
    )

    return {
      ...planned,
      originalCatalogSnapshot: catalog,
      plan: {
        steps: [...projected.steps, ...planned.plan.steps].sort(compareMigrationSteps),
      },
    }
  } catch (cause) {
    throw migrationPlanningError(cause)
  }
}

export type {
  MigrationNamespaceTarget,
  MigrationRelationTarget,
  MigrationColumnTarget,
  MigrationIndexTarget,
  MigrationTarget,
  MigrationColumnReference,
  MigrationStep,
  MigrationPlan,
  MigrationSemanticProfile,
  MigrationPlanningContext,
  PlannedMigration,
}

export {
  compareCodeUnits,
  compareMigrationTargets,
  compareNamespaces,
  migrationPlanningError,
  planMigration,
  validateDesiredNames,
}
