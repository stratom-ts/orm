import type {
  DialectMigrationAdapter,
  MigrationLoweringPolicy,
  MigrationProgram,
  MigrationRuntimeSuccess,
} from '@/ddl/migrationProgram'
import { migrationTargetsEqual } from '@/ddl/migrationProgram'
import type { CatalogSnapshot } from '@/dialects/catalog'
import type { Dialect } from '@/dialects/types'
import type {
  NamespaceContext,
  NamespaceIdentifierInput,
} from '@/migrations/canonicalRelationIdentity'
import { enrichMigrationError } from '@/migrations/migrationDiagnostics'
import type { MigrationOwnershipDeclaration } from '@/migrations/migrationOwnership'
import { createCatalogRequest } from '@/migrations/migrationOwnership'
import { operationCleanupFailures, operationPrimaryFailure } from '@/operations/cleanup'
import type { Executor } from '@/query'
import { withQuerySource } from '@/query/executor'
import { columnNamesFingerprint } from '@/schemas/physicalColumn'
import type { TableHandle } from '@/types'
import type { MigrationExecutionStage } from '@/utils/error'
import {
  MigrationError,
  SchemaError,
  attempt,
  attemptSync,
  isErrorTag,
} from '@/utils/error'

import { createHistoryRecorder, historyReaders } from './migrationHistory'
import type { MigrationBaseline, MigrationHistory } from './migrationHistoryTypes'
import type {
  MigrationPlan,
  MigrationSemanticProfile,
  MigrationStep,
  MigrationTarget,
} from './migrationPlan'
import { migrationPlanningError, planMigration } from './migrationPlan'
import type { MigrationReport } from './migrationReport'
import { readMigrationReport } from './migrationReport'
import type { MigrationColumnRename } from './renameColumn'
import { hasPendingColumnRenames } from './renameColumn'

/** Destructive migrate operations that require explicit execution permission. */
type MigrationAllow = 'dangerouslyDropColumn' | 'dropTable' | 'dropIndex'
type MigrationTargetAllow = MigrationAllow | 'repairInvalidIndex'
type MigrationPolicyProfile = 'expand-only' | 'sync'

type TargetGrant = Readonly<{
  target: MigrationTarget
  operations: ReadonlySet<MigrationTargetAllow>
}>

/** Cancellation, coordination deadline, and optional concurrent statement timeout. */
type MigrationExecuteOptions = Readonly<{
  signal?: AbortSignal
  lockTimeoutMs?: number
  /**
   * Optional statement deadline; zero disables it, omission preserves the session
   * setting.
   */
  statementTimeoutMs?: number
}>

/** Non-executable statement preview; every bound parameter is redacted. */
type MigrationDryRunStatement = Readonly<{
  sql: string
  /** One `[REDACTED]` marker per bound parameter, preserving count and order. */
  params: readonly '[REDACTED]'[]
}>

/** Non-executable physical action projected from dialect whole-plan lowering. */
type MigrationDryRunAction = Readonly<{
  target?: MigrationTarget
  repair?: 'drop' | 'create'
  sourceStepIndexes: readonly number[]
  transaction: 'required' | 'allowed' | 'forbidden'
  statements: readonly MigrationDryRunStatement[]
}>

/** Ordered, non-executable physical preview of a complete Migration Plan. */
type MigrationDryRun = Readonly<{
  phases?: MigrationProgram['phases']
  atomicity: 'plan-atomic' | 'statement-atomic' | 'non-atomic'
  preconditions: MigrationProgram['preconditions']
  actions: readonly MigrationDryRunAction[]
}>

type MigrateBuilder = {
  /** Read audit records in execution order without initializing storage. */
  history(): Promise<MigrationHistory>
  /** Resolve the latest acknowledged, converged declaration for this scope. */
  baseline(): Promise<MigrationBaseline>
  /**
   * Compare the verified baseline independently with current declarations and live
   * storage.
   */
  report(): Promise<MigrationReport>
  /** Declares an explicit mapping between physical column identifiers. */
  renameColumn(intent: MigrationColumnRename): MigrateBuilder
  /**
   * Grants execution permission for destructive migration operations.
   *
   * @param ops - Destructive operations to permit.
   */
  allow(...ops: MigrationAllow[]): MigrateBuilder
  /** Grants destructive operations for one exact canonical Migration Target. */
  allowFor(
    target: Extract<MigrationTarget, { kind: 'index' }>,
    ...ops: MigrationTargetAllow[]
  ): MigrateBuilder
  allowFor(target: MigrationTarget, ...ops: MigrationAllow[]): MigrateBuilder
  /** Selects concurrent standalone index execution on supported dialects. */
  concurrentIndexes(): MigrateBuilder
  /** Consents to committed phases surviving a later failure. */
  allowPartialApplication(): MigrateBuilder
  /** Selects the named execution policy; the last selected profile applies. */
  policy(profile: MigrationPolicyProfile): MigrateBuilder

  /**
   * Builds a semantic Migration Plan without lowering or executing it.
   *
   * @throws {SchemaError} Authored schema or registration is invalid.
   * @throws {MigrationError} Planning or catalog introspection fails; driver causes
   *   retain their origin.
   */
  plan(): Promise<MigrationPlan>

  /**
   * Lowers the complete plan and returns ordered SQL with all bound values redacted.
   *
   * @throws {SchemaError} Authored schema or registration is invalid.
   * @throws {MigrationError} Planning, catalog introspection, or lowering is blocked;
   *   driver causes retain their origin.
   */
  dryRun(): Promise<MigrationDryRun>

  /**
   * Plans and executes the migration through the selected dialect.
   *
   * @param options - Optional cancellation signal and lock deadline.
   *
   * @throws {SchemaError} Authored schema or registration is invalid.
   * @throws {MigrationError} Migration is blocked or fails during execution; `defect:
   *   true` identifies a wrapped defect.
   * @throws {QueryError} Execution is attempted from an invalid client or transaction
   *   scope.
   */
  execute(options?: MigrationExecuteOptions): Promise<void>
}

/**
 * Adds an execution phase without replacing an already structured migration failure.
 *
 * @param cause - Failure to structure.
 * @param stage - Migration stage that observed the failure.
 */
function phaseError(
  cause: unknown,
  stage: MigrationExecutionStage,
  mode: 'preview' | 'execution' = 'execution',
): unknown {
  if (isErrorTag(cause, 'SchemaError')) return cause

  if (
    !isErrorTag(cause, 'MigrationError') &&
    !isErrorTag(cause, 'QueryError') &&
    !isErrorTag(cause, 'DriverError')
  ) {
    if (mode === 'preview') return cause

    return new MigrationError({
      message: `Migration ${stage} failed`,
      cause,
      defect: true,
      stage,
      outcome: 'unchanged',
      retryable: false,
    })
  }

  if (isErrorTag(cause, 'QueryError') || isErrorTag(cause, 'DriverError'))
    return new MigrationError({
      message: `Migration ${stage} failed${isErrorTag(cause, 'QueryError') ? `: ${cause.message}` : ''}`,
      cause,
      stage,
      outcome: 'unchanged',
      retryable: false,
    })

  if (cause.stage !== undefined) return cause

  return enrichMigrationError(cause, {
    message: `Migration ${stage} failed: ${cause.message}`,
    stage,
    outcome: cause.outcome ?? 'unchanged',
    retryable: cause.retryable ?? false,
  })
}

/**
 * Resolves and validates the finite migration lock deadline.
 *
 * @param options - Migration execution options containing an optional lock timeout.
 */
function lockTimeout(options: MigrationExecuteOptions | undefined): number | undefined {
  const value = options?.lockTimeoutMs

  if (value === undefined) return undefined

  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new MigrationError({
      message: 'Migration lockTimeoutMs must be a finite non-negative number',
      stage: 'lock',
      outcome: 'unchanged',
      retryable: false,
    })
  }

  return value
}

function statementTimeout(
  options: MigrationExecuteOptions | undefined,
): number | undefined {
  const value = options?.statementTimeoutMs

  if (
    value !== undefined &&
    (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
  )
    throw new MigrationError({
      message: 'Migration statementTimeoutMs must be a finite non-negative number',
      stage: 'permission',
      outcome: 'unchanged',
      retryable: false,
    })

  return value
}

/** Validates deadlines before acquiring an operation session. */
function executionControls(options: MigrationExecuteOptions | undefined) {
  const lockTimeoutMs = lockTimeout(options)
  const statementTimeoutMs = statementTimeout(options)

  return {
    ...(lockTimeoutMs === undefined ? {} : { lockTimeoutMs }),
    ...(statementTimeoutMs === undefined ? {} : { statementTimeoutMs }),
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
  }
}

/**
 * Maps a destructive semantic step to its required permission.
 *
 * @param step - Migration step to classify.
 */
function allowForStep(step: MigrationStep): MigrationAllow | undefined {
  switch (step.kind) {
    case 'drop_column':
      return undefined
    case 'drop_table':
      return 'dropTable'
    case 'drop_index':
      return 'dropIndex'
    case 'ensure_namespace':
    case 'create_table':
    case 'rename_column':
    case 'add_column':
    case 'alter_column_type':
    case 'add_foreign_key':
    case 'add_unique_constraint':
    case 'set_not_null':
    case 'drop_not_null':
    case 'create_index':
      return undefined
  }
}

function snapshotTarget(target: MigrationTarget): MigrationTarget {
  if (target.kind === 'namespace')
    return {
      kind: 'namespace',
      namespace: target.namespace.map((s) => ({ ...s, identifier: { ...s.identifier } })),
    }

  const relation = {
    namespace: target.relation.namespace.map((s) => ({
      ...s,
      identifier: { ...s.identifier },
    })),
    relation: { ...target.relation.relation },
  }

  if (target.kind === 'relation') return { kind: 'relation', relation }

  return target.kind === 'column'
    ? { kind: 'column', relation, column: { ...target.column } }
    : { kind: 'index', relation, index: { ...target.index } }
}

function validateTargetGrant(
  target: MigrationTarget,
  operation: MigrationTargetAllow,
): void {
  if (
    !['dangerouslyDropColumn', 'dropTable', 'dropIndex', 'repairInvalidIndex'].includes(
      operation,
    )
  )
    throw new SchemaError({ message: `Unknown migration permission '${operation}'` })

  const expectedKind =
    operation === 'dropTable'
      ? 'relation'
      : operation === 'dropIndex' || operation === 'repairInvalidIndex'
        ? 'index'
        : 'column'

  if (target.kind !== expectedKind)
    throw new SchemaError({
      message: `Migration permission '${operation}' requires a ${expectedKind} target`,
    })
}

function assertProfileAllows(
  profile: MigrationPolicyProfile | undefined,
  steps: readonly MigrationStep[],
): void {
  if (profile !== 'expand-only') return

  const allowed = new Set([
    'ensure_namespace',
    'create_table',
    'add_column',
    'create_index',
    'add_foreign_key',
    'add_unique_constraint',
  ])

  const blocked = steps.find((step) => !allowed.has(step.kind))

  if (blocked)
    throw new MigrationError({
      message: `Migration profile 'expand-only' does not permit '${blocked.kind}'`,
      stage: 'permission',
      outcome: 'unchanged',
      retryable: false,
    })
}

function loweringPolicy(
  allowed: ReadonlySet<MigrationAllow>,
  grants: readonly TargetGrant[],
  options: Pick<MigrateBuilderOptions, 'concurrentIndexes'>,
): MigrationLoweringPolicy {
  const dangerousTargets = grants
    .filter(
      (grant) =>
        grant.operations.has('dangerouslyDropColumn') && grant.target.kind === 'column',
    )
    .map((grant) => grant.target as Extract<MigrationTarget, { kind: 'column' }>)

  return {
    ...(options.concurrentIndexes ? { concurrentIndexes: true } : {}),
    columnDrop: allowed.has('dangerouslyDropColumn') ? 'dangerous' : 'guarded',
    ...(dangerousTargets.length ? { dangerousColumnDropTargets: dangerousTargets } : {}),
  }
}

/** Runs the shared, all-or-nothing whole-plan lowering boundary. */
function lowerPlan(
  migration: DialectMigrationAdapter,
  planned: Parameters<DialectMigrationAdapter['lower']>[0],
  expected: Parameters<DialectMigrationAdapter['lower']>[1],
  mode: 'preview' | 'execution' = 'execution',
  policy: MigrationLoweringPolicy = { columnDrop: 'guarded' },
): MigrationProgram {
  const lowering = attemptSync(() => migration.lower(planned, expected, policy))

  if (!lowering.ok) throw phaseError(lowering.error, 'lowering', mode)

  const lowered = lowering.value

  if (lowered.issues) {
    const sourceStepIndexes = [
      ...new Set(lowered.issues.flatMap((issue) => issue.sourceStepIndexes)),
    ].sort((left, right) => left - right)

    throw new MigrationError({
      message: lowered.issues.map((issue) => issue.message).join('\n'),
      stage: 'lowering',
      outcome: 'unchanged',
      retryable: false,
      sourceStepIndexes,
      capabilityIssues: lowered.issues,
    })
  }

  return lowered.program
}

/** Copies the physical program into a review-only shape without executable callbacks. */
function dryRunProgram(program: MigrationProgram): MigrationDryRun {
  return {
    atomicity: program.atomicity,
    ...(program.phases
      ? {
          phases: program.phases.map((phase) => ({
            ...phase,
            actionIndexes: [...phase.actionIndexes],
          })),
        }
      : {}),
    preconditions: program.preconditions.map((precondition) => ({
      ...precondition,
      sourceStepIndexes: [...precondition.sourceStepIndexes],
      ...(precondition.kind === 'column_has_no_nulls'
        ? {
            relation: {
              namespace: precondition.relation.namespace.map((segment) => ({
                ...segment,
                identifier: { ...segment.identifier },
              })),
              relation: { ...precondition.relation.relation },
            },
          }
        : {
            target: {
              ...precondition.target,
              relation: {
                namespace: precondition.target.relation.namespace.map((segment) => ({
                  ...segment,
                  identifier: { ...segment.identifier },
                })),
                relation: { ...precondition.target.relation.relation },
              },
              column: { ...precondition.target.column },
            },
          }),
    })),
    actions: program.actions.map((action) => ({
      ...(action.target ? { target: snapshotTarget(action.target) } : {}),
      ...(action.repair ? { repair: action.repair } : {}),
      sourceStepIndexes: [...action.sourceStepIndexes],
      transaction: action.transaction,
      statements: action.statements.map((statement) => ({
        sql: statement.sql,
        params: statement.params.map(() => '[REDACTED]' as const),
      })),
    })),
  }
}

type MigrationObservationOptions = Pick<
  MigrateBuilderOptions,
  | 'historyDialect'
  | 'schemas'
  | 'migration'
  | 'migrationOwnership'
  | 'defaultNamespace'
  | 'renames'
  | 'concurrentIndexes'
>

/**
 * Introspects the operation session and creates its canonical semantic plan.
 *
 * @param executor - Executor bound to the operation session.
 */
async function observeMigrationPlan(
  executor: Executor,
  options: MigrationObservationOptions,
  mode: 'preview' | 'execution' = 'execution',
) {
  const { schemas, migration, migrationOwnership, defaultNamespace } = options
  const { planning } = migration
  const planOptions = {
    renames: options.renames,
    registrationDefault: defaultNamespace,
    migrationOwnership,
  }

  const observeRenameDependencies = (snapshot: CatalogSnapshot) => {
    try {
      return hasPendingColumnRenames(snapshot, planning, planOptions)
    } catch (cause) {
      throw phaseError(migrationPlanningError(cause), 'planning', mode)
    }
  }

  let request

  try {
    request = {
      ...createCatalogRequest(schemas, migrationOwnership ?? [], defaultNamespace),
      ...(options.historyDialect ? { historyEnabled: true } : {}),
      ...(options.renames?.length ? { observeRenameDependencies } : {}),
    }
  } catch (cause) {
    throw phaseError(cause, 'planning', mode)
  }

  let catalog

  try {
    catalog = await migration.catalog.introspectCatalog(
      withQuerySource(executor, 'catalog'),
      request,
    )
  } catch (cause) {
    throw phaseError(cause, 'introspection', mode)
  }

  let planned

  try {
    planned = planMigration(schemas, catalog, planning, planOptions)
  } catch (cause) {
    throw phaseError(cause, 'planning', mode)
  }

  return {
    planned,
    expected: expectedMigrationProfile(schemas, catalog, planning, defaultNamespace),
  }
}

/** Resolves the executing profile independently from the planned registrations. */
function expectedMigrationProfile(
  schemas: readonly TableHandle[],
  catalog: Parameters<typeof planMigration>[1],
  planning: Parameters<typeof planMigration>[2],
  defaultNamespace: readonly NamespaceIdentifierInput[] | undefined,
): MigrationSemanticProfile {
  return {
    ...(planning.columnNames
      ? {
          columnNamesFingerprint: columnNamesFingerprint(
            schemas,
            planning.identity.create({
              context: catalog.namespaceContext,
              registrationDefault: defaultNamespace,
            }),
            planning.columnNames,
          ),
        }
      : {}),
    identityAdapter: planning.identity.id,
    namespaceContext: catalog.namespaceContext,
    ...(defaultNamespace === undefined ? {} : { registrationDefault: defaultNamespace }),
  }
}

/** Checks permissions before lowering the authoritative Migration Plan. */
async function prepareMigration(
  executor: Executor,
  planningOptions: Parameters<typeof observeMigrationPlan>[1],
  allowed: ReadonlySet<MigrationAllow>,
  grants: readonly TargetGrant[],
  profile: MigrationPolicyProfile | undefined,
) {
  const { planned, expected } = await observeMigrationPlan(executor, planningOptions)
  assertProfileAllows(profile, planned.plan.steps)

  for (const step of planned.plan.steps) {
    const permission = allowForStep(step)

    if (
      permission &&
      !allowed.has(permission) &&
      !(
        profile === 'sync' &&
        (permission === 'dropTable' || permission === 'dropIndex')
      ) &&
      !grants.some(
        (grant) =>
          grant.operations.has(permission) &&
          migrationTargetsEqual(grant.target, step.target),
      )
    ) {
      throw new MigrationError({
        message: `Destructive migration step '${step.kind}' requires allow('${permission}')`,
        stage: 'permission',
        outcome: 'unchanged',
        retryable: false,
      })
    }
  }

  const program = lowerPlan(
    planningOptions.migration,
    planned,
    expected,
    'execution',
    loweringPolicy(allowed, grants, planningOptions),
  )

  return { program, planned }
}

async function preparePermittedMigration(
  executor: Executor,
  planningOptions: MigrateBuilderOptions,
  allowed: ReadonlySet<MigrationAllow>,
  grants: readonly TargetGrant[],
  profile: MigrationPolicyProfile | undefined,
  history?: ReturnType<typeof createHistoryRecorder>,
) {
  const { program, planned } = await prepareMigration(
    executor,
    planningOptions,
    allowed,
    grants,
    profile,
  )

  for (const action of program.actions) {
    if (
      action.repair === 'drop' &&
      !grants.some(
        (grant) =>
          grant.operations.has('repairInvalidIndex') &&
          action.target !== undefined &&
          migrationTargetsEqual(grant.target, action.target),
      )
    )
      throw new MigrationError({
        message:
          "Invalid index recovery requires allowFor(exactIndexTarget, 'repairInvalidIndex')",
        stage: 'permission',
        outcome: 'unchanged',
        retryable: false,
        sourceStepIndexes: action.sourceStepIndexes,
      })
  }

  if (
    program.actions.some((action) => action.transaction === 'forbidden') &&
    !planningOptions.allowPartialApplication
  )
    throw new MigrationError({
      message:
        'Transaction-forbidden migration actions require allowPartialApplication()',
      stage: 'permission',
      outcome: 'unchanged',
      retryable: false,
    })

  history?.prepared(program, planned)
  return program
}

type MigrateBuilderOptions = {
  historyDialect?: Dialect
  inTransaction?: boolean
  concurrentIndexes?: boolean
  allowPartialApplication?: boolean
  renames?: readonly MigrationColumnRename[]
  schemas: readonly TableHandle[]
  migration: DialectMigrationAdapter
  /**
   * Runs migration work on one pinned operation session.
   *
   * @param operation - Work receiving the session executor and lifecycle capabilities.
   */
  runOperation: <T>(
    /**
     * Performs migration work on one pinned operation session.
     *
     * @param executor - Executor bound to the operation session.
     * @param databaseIdentity - Stable identity of the session database.
     * @param discard - Marks the physical session for disposal.
     * @param cancel - Cancels work running on the physical session.
     */
    operation: (
      executor: Executor,
      databaseIdentity: string,
      discard: () => void,
      cancel: () => Promise<void>,
      namespaceContext?: NamespaceContext,
    ) => Promise<T>,
  ) => Promise<T>
  applicationId?: string
  defaultNamespace?: readonly NamespaceIdentifierInput[]
  migrationOwnership?: readonly MigrationOwnershipDeclaration[]

  /** Verifies that the current client context permits migration execution. */
  assertCanExecute?: () => void
}

/**
 * Desired-state migration orchestration. Planning and permissions remain generic;
 * lowering and all execution mechanics belong to the selected dialect migration facet.
 *
 * @example
 *   const migrate = createMigrateBuilder({ schemas, migration, runOperation })
 *   await migrate.allow('dangerouslyDropColumn').execute()
 *
 * @param options - Migration schemas, selected member, operation runner, and policy.
 *
 * @returns A migration builder separating generic planning and permissions from dialect
 *   execution.
 */
// oxlint-disable-next-line max-lines-per-function -- The public methods capture execution snapshots.
function createMigrateBuilder(options: MigrateBuilderOptions): MigrateBuilder {
  const { migration, runOperation, applicationId, assertCanExecute } = options
  const { schemas, defaultNamespace, migrationOwnership, renames } = options
  const planningOptions = {
    historyDialect: options.historyDialect,
    schemas,
    migration,
    defaultNamespace,
    migrationOwnership,
    renames,
  }

  const allowed = new Set<MigrationAllow>()
  const grants: TargetGrant[] = []
  let concurrentIndexes = options.concurrentIndexes ?? false
  let allowPartialApplication = options.allowPartialApplication ?? false
  let profile: MigrationPolicyProfile | undefined

  const intents: MigrationColumnRename[] = []
  const snapshot = () => ({
    ...planningOptions,
    inTransaction: options.inTransaction,
    concurrentIndexes,
    allowPartialApplication,
    runOperation,
    applicationId,
    assertCanExecute,
    renames: intents.map((intent) => ({ ...intent })),
  })

  const grantSnapshot = () =>
    grants.map((grant) => ({
      target: snapshotTarget(grant.target),
      operations: new Set(grant.operations),
    }))

  const readers = historyReaders(options)
  const builder: MigrateBuilder = {
    history: () => runMigrationPreview(readers.history),
    baseline: () => runMigrationPreview(readers.baseline),
    report: () => runMigrationPreview(() => readMigrationReport(snapshot())),
    renameColumn(intent) {
      intents.push({ table: intent.table, from: intent.from, to: intent.to })
      return builder
    },
    concurrentIndexes() {
      concurrentIndexes = true
      return builder
    },
    allowPartialApplication() {
      allowPartialApplication = true
      return builder
    },
    allow(...ops) {
      if (
        ops.some(
          (op) => !['dangerouslyDropColumn', 'dropTable', 'dropIndex'].includes(op),
        )
      )
        throw new SchemaError({
          message:
            'Global migration permission must be dangerouslyDropColumn, dropTable, or dropIndex; repairInvalidIndex requires allowFor an exact index target',
        })

      for (const op of ops) allowed.add(op)
      return builder
    },
    allowFor(target, ...ops) {
      for (const op of ops) validateTargetGrant(target, op)
      grants.push({ target: snapshotTarget(target), operations: new Set(ops) })
      return builder
    },
    policy(value) {
      profile = value
      return builder
    },
    plan: () =>
      createMigrationPreview(
        snapshot(),
        new Set(allowed),
        grantSnapshot(),
        profile,
      ).plan(),
    dryRun: () =>
      createMigrationPreview(
        snapshot(),
        new Set(allowed),
        grantSnapshot(),
        profile,
      ).dryRun(),
    execute: (executeOptions) =>
      executeMigration(
        snapshot(),
        new Set(allowed),
        grantSnapshot(),
        profile,
        executeOptions,
      ),
  }

  return builder
}

/**
 * Runs an authoritative migration and preserves its outcome through session cleanup
 * failures.
 *
 * @param options - Configuration and dependencies for this operation.
 * @param allowed - Destructive operations explicitly permitted for this migration
 *   execution.
 * @param executeOptions - Lock deadline and cancellation controls supplied by the caller.
 */
async function executeMigration(
  options: MigrateBuilderOptions,
  allowed: Set<MigrationAllow>,
  grants: readonly TargetGrant[],
  profile: MigrationPolicyProfile | undefined,
  executeOptions: Parameters<MigrateBuilder['execute']>[0],
): Promise<void> {
  const { migration, runOperation, applicationId, assertCanExecute } = options
  const controls = executionControls(executeOptions)

  assertMigrationPermission(assertCanExecute)

  let success: MigrationRuntimeSuccess | undefined

  try {
    await runOperation(async (executor, databaseIdentity, discard, cancel) => {
      const history = createHistoryRecorder(options, databaseIdentity, profile)

      const execution = await attempt(() =>
        migration.execute({
          ...(history ? { history } : {}),
          executor,
          databaseIdentity,
          discard,
          cancel,
          ...controls,
          ...(options.allowPartialApplication ? { allowPartialApplication: true } : {}),
          ...(applicationId === undefined ? {} : { applicationId }),
          /** Builds, validates, and lowers the plan inside the execution snapshot. */
          prepare: () =>
            preparePermittedMigration(
              executor,
              options,
              allowed,
              grants,
              profile,
              history,
            ),
          /** Checks the same desired schema against the final authoritative catalog. */
          validate: () => validateMigrationResult(executor, options, allowed, grants),
        }),
      )

      if (!execution.ok) throwAdapterExecutionError(execution.error, discard)

      success = execution.value
    })
  } catch (cause) {
    throwExecutionCleanup(cause, success)
  }
}

/** Reports final observation and reconciliation failures at the validation stage. */
async function validateMigrationResult(
  executor: Executor,
  planningOptions: Parameters<typeof observeMigrationPlan>[1],
  allowed: ReadonlySet<MigrationAllow>,
  grants: readonly TargetGrant[],
): Promise<void> {
  try {
    await validateMigrationConvergence(executor, planningOptions, allowed, grants)
  } catch (cause) {
    if (isErrorTag(cause, 'MigrationError'))
      throw enrichMigrationError(cause, { stage: 'validation' })

    throw cause
  }
}

/** Checks the desired schema against the final authoritative catalog. */
async function validateMigrationConvergence(
  executor: Executor,
  planningOptions: Parameters<typeof observeMigrationPlan>[1],
  allowed: ReadonlySet<MigrationAllow>,
  grants: readonly TargetGrant[],
): Promise<void> {
  const { planned, expected } = await observeMigrationPlan(executor, planningOptions)
  const final = lowerPlan(
    planningOptions.migration,
    planned,
    expected,
    'execution',
    loweringPolicy(allowed, grants, planningOptions),
  )

  if (planned.plan.steps.length || final.actions.length)
    throw new MigrationError({
      message: 'Migration did not converge to the desired schema',
    })
}

/**
 * Reports session cleanup while preserving the acknowledged database outcome and primary
 * failure.
 *
 * @param cause - Original rejection whose identity and failure details must be preserved.
 * @param success - Acknowledged database outcome, if execution completed before cleanup
 *   failed.
 */
function throwExecutionCleanup(
  cause: unknown,
  success: MigrationRuntimeSuccess | undefined,
): never {
  if (isErrorTag(cause, 'MigrationError')) throw cause

  const cleanupFailures = operationCleanupFailures(cause)
  cause = operationPrimaryFailure(cause)

  if (
    isErrorTag(cause, 'SchemaError') &&
    success === undefined &&
    cleanupFailures.length === 0
  )
    throw cause

  if (success) {
    throw new MigrationError({
      message: `Migration session cleanup failed${isErrorTag(cause, 'SchemaError') ? `: ${cause.message}` : ''}`,
      cause,
      ...(isDefect(cause) ? { defect: true as const } : {}),
      stage: 'sessionCleanup',
      outcome: success.outcome,
      ...(success.completedActions ? { completedActions: success.completedActions } : {}),
      retryable: false,
      cleanupFailures: [{ stage: 'sessionCleanup', cause }, ...cleanupFailures],
    })
  }

  throw new MigrationError({
    message: `Migration operation session failed${isErrorTag(cause, 'SchemaError') ? `: ${cause.message}` : ''}`,
    cause,
    ...(isDefect(cause) ? { defect: true as const } : {}),
    stage: 'sessionCleanup',
    outcome: 'unchanged',
    retryable: false,
    ...(cleanupFailures.length ? { cleanupFailures } : {}),
  })
}

/** Checks execution permission and preserves the permission failure's migration stage. */
function assertMigrationPermission(assertCanExecute: (() => void) | undefined): void {
  try {
    assertCanExecute?.()
  } catch (cause) {
    throw phaseError(cause, 'permission')
  }
}

/**
 * Builds planning and SQL-preview entry points without executing migration actions.
 *
 * @param options - Configuration and dependencies for this operation.
 *
 * @returns Planning and SQL-preview entry points without executing migration actions.
 */
function createMigrationPreview(
  options: MigrateBuilderOptions,
  allowed: ReadonlySet<MigrationAllow>,
  grants: readonly TargetGrant[],
  profile: MigrationPolicyProfile | undefined,
): Pick<MigrateBuilder, 'plan' | 'dryRun'> {
  const { migration, runOperation } = options
  const planningOptions = options
  return {
    /** Builds a semantic Migration Plan without lowering or executing it. */
    async plan() {
      return runMigrationPreview(() =>
        runOperation(
          async (executor) =>
            (await observeMigrationPlan(executor, planningOptions, 'preview')).planned
              .plan,
        ),
      )
    },

    /** Builds and lowers the plan without executing physical actions. */
    async dryRun() {
      const policy = loweringPolicy(allowed, grants, planningOptions)

      return runMigrationPreview(() =>
        runOperation(async (executor) => {
          const { planned, expected } = await observeMigrationPlan(
            executor,
            planningOptions,
            'preview',
          )

          assertProfileAllows(profile, planned.plan.steps)

          return dryRunProgram(lowerPlan(migration, planned, expected, 'preview', policy))
        }),
      )
    },
  }
}

/**
 * Preserves expected preview errors and leaves defects unchanged.
 *
 * @param operation - Work to run within the current session or error boundary.
 *
 * @returns The preview result after successful session cleanup.
 */
async function runMigrationPreview<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    const cleanupFailures = operationCleanupFailures(error)
    const cause = operationPrimaryFailure(error)

    if (isErrorTag(cause, 'MigrationError')) throw cause

    if (
      isErrorTag(cause, 'QueryError') ||
      isErrorTag(cause, 'DriverError') ||
      cleanupFailures.length
    ) {
      throw new MigrationError({
        message: `Migration ${cleanupFailures.length ? 'session cleanup' : 'introspection'} failed${isErrorTag(cause, 'QueryError') ? `: ${cause.message}` : ''}`,
        cause,
        ...(isDefect(cause) ? { defect: true as const } : {}),
        stage: cleanupFailures.length ? 'sessionCleanup' : 'introspection',
        outcome: 'unchanged',
        retryable: false,
        ...(cleanupFailures.length ? { cleanupFailures } : {}),
      })
    }

    throw cause
  }
}

/**
 * Discards uncertain sessions when an adapter throws an unstructured execution failure.
 *
 * @param cause - Original rejection whose identity and failure details must be preserved.
 * @param discard - Callback that prevents reuse of the current physical session.
 */
function throwAdapterExecutionError(cause: unknown, discard: () => void): never {
  if (isErrorTag(cause, 'MigrationError')) throw cause
  if (isErrorTag(cause, 'SchemaError')) throw cause

  discard()
  throw new MigrationError({
    message: 'Migration DDL execution failed',
    cause: cause,
    ...(isDefect(cause) ? { defect: true as const } : {}),
    stage: 'ddl',
    outcome: 'unknown',
    retryable: false,
  })
}

/** Marks only invariant or unrecognized failures as defects. */
function isDefect(cause: unknown): boolean {
  return (
    !isErrorTag(cause, 'MigrationError') &&
    !isErrorTag(cause, 'QueryError') &&
    !isErrorTag(cause, 'DriverError') &&
    !isErrorTag(cause, 'SchemaError')
  )
}

export type {
  MigrateBuilderOptions,
  MigrationAllow,
  MigrationPolicyProfile,
  MigrationExecuteOptions,
  MigrationDryRunStatement,
  MigrationDryRunAction,
  MigrationDryRun,
  MigrateBuilder,
}

export { createMigrateBuilder }
