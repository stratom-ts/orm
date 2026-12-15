import type {
  MigrationHistoryCompletion,
  MigrationHistoryRecorder,
  MigrationPrecondition,
  MigrationProgram,
  MigrationRuntimeOptions,
} from '@/ddl/migrationProgram'
import {
  enrichMigrationError,
  migrationExecutionError,
} from '@/migrations/migrationDiagnostics'
import { MigrationOwnershipSchemaError } from '@/migrations/migrationOwnership'
import type { Executor } from '@/query'
import type { QuerySource } from '@/query/observation'
import type { MigrationCleanupFailure, MigrationExecutionStage } from '@/utils/error'
import { InvariantError, MigrationError, isErrorTag } from '@/utils/error'

import { sqliteClassifyDriverError } from '../classifyDriverError'
import { asciiFoldSqliteIdentifier } from '../identity'

import { SqliteMigrationCapabilityError } from './error'
import { initializeSqliteHistory } from './history'
import { quoteSqliteIdentifier } from './sql'

const DEFAULT_SQLITE_MIGRATION_LOCK_TIMEOUT_MS = 30_000
const RETRY_WAIT_MS = 10

type Failure = {
  cause: unknown
  stage: MigrationExecutionStage
  actionIndex?: number
  sourceStepIndexes?: readonly number[]
}

type State = {
  transactionOpen: boolean
  attemptedActions: number
  committed: boolean
  commitAttempted: boolean
  rollbackAcknowledged: boolean
  uncertain: boolean
  busyTimeout?: number
  foreignKeys?: number
  primary?: Failure
  cleanupFailures: MigrationCleanupFailure[]
}

/** Keeps stage selection separate from outcome and provenance reconstruction. */
function failureStage(error: Failure): MigrationExecutionStage {
  const structured = isErrorTag(error.cause, 'MigrationError') ? error.cause : undefined
  return error.stage === 'validation' ? 'validation' : (structured?.stage ?? error.stage)
}

/** Formats stage/action context and recognized diagnostics without native text. */
function failureMessage(
  error: Failure,
  stage: MigrationExecutionStage,
  actionIndex: number | undefined,
  structured: MigrationError | undefined,
): string {
  const cause = error.cause
  const detail =
    structured?.message ??
    (isErrorTag(cause, 'InvariantError') ||
    cause instanceof SqliteMigrationCapabilityError
      ? cause.message
      : undefined)

  const action = actionIndex === undefined ? '' : ` during action ${actionIndex + 1}`
  return `SQLite migration ${stage} failed${action}${detail === undefined ? '' : `: ${detail}`}`
}

/** Retains structured provenance while applying the known SQLite transaction outcome. */
function failure(
  error: Failure,
  outcome: 'unchanged' | 'rolledBack' | 'applied' | 'unknown',
  cleanupFailures: readonly MigrationCleanupFailure[],
  retryable = false,
): MigrationError {
  const structured = isErrorTag(error.cause, 'MigrationError') ? error.cause : undefined
  const stage = failureStage(error)

  return migrationExecutionError(error.cause, {
    message: (actionIndex) => failureMessage(error, stage, actionIndex, structured),
    defect:
      !isErrorTag(error.cause, 'QueryError') &&
      !isErrorTag(error.cause, 'DriverError') &&
      !isErrorTag(error.cause, 'SchemaError'),
    stage,
    outcome,
    retryable,
    actionIndex: error.actionIndex,
    sourceStepIndexes: error.sourceStepIndexes,
    capabilityIssues: undefined,
    cleanupFailures: cleanupFailures.length ? cleanupFailures : undefined,
  })
}

/** Reports an abort only between synchronous native calls. */
function assertNotAborted(
  options: MigrationRuntimeOptions,
  stage: MigrationExecutionStage,
): void {
  if (options.signal?.aborted)
    throw new MigrationError({
      message: 'SQLite migration was aborted',
      stage,
      outcome: 'unchanged',
      retryable: true,
    })
}

/** Waits briefly for a competing writer, or returns promptly on abort. */
async function retryWait(
  options: MigrationRuntimeOptions,
  deadline: number,
): Promise<void> {
  const duration = Math.min(RETRY_WAIT_MS, Math.max(0, deadline - performance.now()))

  if (!duration) return

  await new Promise<void>((resolve) => {
    const wait = {
      timer: setTimeout(() => wait.finish(), duration),
      finish: () => {
        clearTimeout(wait.timer)
        options.signal?.removeEventListener('abort', wait.finish)
        resolve()
      },
    }

    options.signal?.addEventListener('abort', wait.finish, { once: true })
  })
}

/** Executes one SQL command on the pinned session. */
async function run(
  options: MigrationRuntimeOptions,
  sql: string,
  source: QuerySource = 'lifecycle',
): Promise<void> {
  await options.executor.run({ sql, params: [] }, { source })
}

/** Reads the current native busy policy before temporarily using nonblocking attempts. */
async function readBusyTimeout(options: MigrationRuntimeOptions): Promise<number> {
  const rows = await options.executor.execute(
    {
      sql: 'pragma busy_timeout',
      params: [],
    },
    { source: 'coordination' },
  )

  const value = (rows[0] as { timeout?: unknown } | undefined)?.timeout

  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new InvariantError('SQLite did not report a valid busy_timeout')
  }

  return value
}

/** Attempts one nonblocking BEGIN and classifies BUSY separately. */
async function tryBegin(
  options: MigrationRuntimeOptions,
): Promise<{ busy: false } | { busy: true; cause: unknown }> {
  try {
    await run(options, 'begin immediate', 'coordination')
    return { busy: false }
  } catch (cause) {
    if (sqliteClassifyDriverError(cause).kind !== 'transient') throw cause

    return { busy: true, cause }
  }
}

/** Retries only BUSY or LOCKED failures until one monotonic deadline. */
async function attemptBegin(
  options: MigrationRuntimeOptions,
  deadline: number,
): Promise<void> {
  let attempted = false
  let lastBusy: unknown

  for (;;) {
    assertNotAborted(options, 'lock')

    if (attempted && performance.now() >= deadline)
      throw failure({ cause: lastBusy, stage: 'lock' }, 'unchanged', [], true)

    const result = await tryBegin(options)

    if (!result.busy) return

    attempted = true
    lastBusy = result.cause
    await retryWait(options, deadline)
  }
}

function lockFailure(
  options: MigrationRuntimeOptions,
  state: State,
  cause: unknown,
): void {
  state.primary = { cause, stage: 'lock' }

  if (!(isErrorTag(cause, 'MigrationError') && cause.retryable)) {
    state.uncertain = true
    options.discard()
  }
}

/** Each writer acquisition uses the same deadline and one immediate try. */
async function beginWriter(
  options: MigrationRuntimeOptions,
  state: State,
  deadline: number,
): Promise<void> {
  try {
    await attemptBegin(options, deadline)
    state.transactionOpen = true
  } catch (cause) {
    lockFailure(options, state, cause)
  }
}

/** Reads the native FK policy before following SQLite's documented rebuild sequence. */
async function readForeignKeys(options: MigrationRuntimeOptions): Promise<number> {
  const rows = await options.executor.execute(
    {
      sql: 'pragma foreign_keys',
      params: [],
    },
    { source: 'lifecycle' },
  )

  const value = (rows[0] as { foreign_keys?: unknown } | undefined)?.foreign_keys

  if (value !== 0 && value !== 1)
    throw new InvariantError('SQLite did not report a valid foreign_keys policy')

  return value
}

/** Takes the writer transaction before any preparation or DDL. */
async function acquire(
  options: MigrationRuntimeOptions,
  state: State,
  deadline: number,
): Promise<void> {
  const timeout = options.lockTimeoutMs ?? DEFAULT_SQLITE_MIGRATION_LOCK_TIMEOUT_MS

  if (!Number.isFinite(timeout) || timeout < 0) {
    state.primary = {
      cause: new InvariantError('Invalid SQLite lock timeout'),
      stage: 'lock',
    }
    return
  }

  try {
    assertNotAborted(options, 'lock')
    state.busyTimeout = await readBusyTimeout(options)
    state.foreignKeys = await readForeignKeys(options)
    await run(options, 'pragma foreign_keys=off')

    if ((await readForeignKeys(options)) !== 0)
      throw new InvariantError('SQLite FK enforcement could not be disabled before BEGIN')

    await run(options, 'pragma busy_timeout=0', 'coordination')
  } catch (cause) {
    lockFailure(options, state, cause)
    return
  }

  await beginWriter(options, state, deadline)
}

/** Rejects programs whose actions cannot run in the writer transaction. */
function validateProgram(program: MigrationProgram): void {
  if (program.atomicity !== 'plan-atomic')
    throw new MigrationError({
      message: 'SQLite migration requires plan-atomic programs',
      stage: 'lowering',
      outcome: 'unchanged',
      retryable: false,
    })

  for (const action of program.actions) {
    if (action.transaction !== 'required' && action.transaction !== 'allowed') {
      throw new MigrationError({
        message: 'SQLite migration action cannot run in a transaction',
        stage: 'lowering',
        outcome: 'unchanged',
        retryable: false,
        sourceStepIndexes: action.sourceStepIndexes,
      })
    }
  }
}

/** Verifies both physical names before any action can write. */
async function assertRenamePrecondition(
  options: MigrationRuntimeOptions,
  precondition: Extract<MigrationPrecondition, { kind: 'column_rename' }>,
): Promise<void> {
  const rows = await options.executor.execute(
    {
      sql: "select name from pragma_table_info(?, 'main')",
      params: [precondition.target.relation.relation.spelling],
    },
    { source: 'catalog' },
  )

  const names = rows.map((row) =>
    asciiFoldSqliteIdentifier((row as { name: string }).name),
  )

  if (
    !names.includes(asciiFoldSqliteIdentifier(precondition.from)) ||
    names.includes(precondition.target.column.comparisonKey)
  )
    throw new MigrationError({
      message: 'Column rename source/destination precondition failed',
      stage: 'precondition',
      outcome: 'unchanged',
      retryable: true,
      sourceStepIndexes: precondition.sourceStepIndexes,
    })
}

/** Rejects a forged or non-main SQLite guard target. */
function assertSqliteGuardTarget(
  precondition: Extract<MigrationPrecondition, { kind: 'column_has_only_nulls' }>,
): void {
  const { target } = precondition
  const relation = target.relation
  const segment = relation.namespace[0]

  if (
    relation.namespace.length !== 1 ||
    segment.role !== 'database' ||
    segment.identifier.comparisonKey !== 'main' ||
    asciiFoldSqliteIdentifier(segment.identifier.spelling) !== 'main' ||
    relation.relation.comparisonKey !==
      asciiFoldSqliteIdentifier(relation.relation.spelling) ||
    target.column.comparisonKey !== asciiFoldSqliteIdentifier(target.column.spelling)
  )
    throw new MigrationError({
      message: 'Invalid SQLite column-drop precondition target',
      stage: 'precondition',
      outcome: 'unchanged',
      retryable: false,
      sourceStepIndexes: precondition.sourceStepIndexes,
    })
}

/** Verifies a guarded column drop against the authoritative data snapshot. */
async function assertColumnDropPrecondition(
  options: MigrationRuntimeOptions,
  precondition: Extract<MigrationPrecondition, { kind: 'column_has_only_nulls' }>,
): Promise<void> {
  const { target } = precondition
  const relation = target.relation
  assertSqliteGuardTarget(precondition)

  const failure = (
    reason: 'contains_non_null_values' | 'verification_failed',
    cause?: unknown,
  ) =>
    new MigrationError({
      message: `Cannot drop column "main".${quoteSqliteIdentifier(relation.relation.spelling)}.${quoteSqliteIdentifier(target.column.spelling)}: ${reason === 'contains_non_null_values' ? 'column contains non-NULL values' : 'could not verify column data'}; use allow('dangerouslyDropColumn') to override the data guard`,
      ...(cause === undefined ? {} : { cause }),
      stage: 'precondition' as const,
      outcome: 'unchanged' as const,
      retryable: false,
      preconditionFailure: { target, reason },
      sourceStepIndexes: precondition.sourceStepIndexes,
    })

  let rows
  try {
    rows = await options.executor.execute(
      {
        sql: `select exists(select 1 from "main".${quoteSqliteIdentifier(relation.relation.spelling)} where ${quoteSqliteIdentifier(target.column.spelling)} is not null) as has_data`,
        params: [],
      },
      { source: 'catalog' },
    )
  } catch (cause) {
    if (isErrorTag(cause, 'QueryError') || isErrorTag(cause, 'DriverError'))
      throw failure('verification_failed', cause)

    throw cause
  }

  if (
    rows.length !== 1 ||
    ![0, 1].includes((rows[0] as { has_data?: number } | undefined)?.has_data ?? -1)
  )
    throw failure('verification_failed')

  if ((rows[0] as { has_data: number }).has_data === 1)
    throw failure('contains_non_null_values')
}

/** Checks the structured main relation target and its authoritative NULL count. */
async function assertPrecondition(
  options: MigrationRuntimeOptions,
  precondition: MigrationPrecondition,
): Promise<void> {
  if (precondition.kind === 'column_has_only_nulls')
    return assertColumnDropPrecondition(options, precondition)

  if (precondition.kind === 'column_rename')
    return assertRenamePrecondition(options, precondition)

  const segment = precondition.relation.namespace[0]
  const table = precondition.relation.relation.spelling

  if (
    precondition.relation.namespace.length !== 1 ||
    segment.role !== 'database' ||
    asciiFoldSqliteIdentifier(segment.identifier.spelling) !== 'main' ||
    segment.identifier.comparisonKey !== 'main' ||
    precondition.relation.relation.comparisonKey !== asciiFoldSqliteIdentifier(table) ||
    !table ||
    !precondition.column
  ) {
    throw new MigrationError({
      message: 'Invalid SQLite main relation precondition target',
      stage: 'precondition',
      outcome: 'unchanged',
      retryable: false,
      sourceStepIndexes: precondition.sourceStepIndexes,
    })
  }

  const rows = await options.executor.execute(
    {
      sql: `select count(*) as count from "main".${quoteSqliteIdentifier(table)} where ${quoteSqliteIdentifier(precondition.column)} is null`,
      params: [],
    },
    { source: 'catalog' },
  )

  const count = (rows[0] as { count?: unknown } | undefined)?.count

  if (typeof count !== 'number' && typeof count !== 'bigint')
    throw new InvariantError('SQLite returned an invalid NULL count')

  if (count < 0 || !Number.isSafeInteger(Number(count)))
    throw new InvariantError('SQLite returned an invalid NULL count')

  if (count > 0)
    throw new MigrationError({
      message: `Column ${quoteSqliteIdentifier(precondition.column)} contains NULL values`,
      stage: 'precondition',
      outcome: 'unchanged',
      retryable: false,
      sourceStepIndexes: precondition.sourceStepIndexes,
    })
}

/** Runs all statements of one physical action in order. */
async function runAction(
  options: MigrationRuntimeOptions,
  state: State,
  action: MigrationProgram['actions'][number],
  actionIndex: number,
): Promise<void> {
  for (const statement of action.statements) {
    assertNotAborted(options, 'ddl')
    state.attemptedActions = actionIndex + 1
    await options.executor.run(statement, { source: 'ddl' })
  }
}

/** Runs preconditions and ordered DDL after whole-program validation. */
async function executeProgram(
  options: MigrationRuntimeOptions,
  state: State,
  program: MigrationProgram,
): Promise<void> {
  for (const precondition of program.preconditions) {
    try {
      assertNotAborted(options, 'precondition')
      await assertPrecondition(options, precondition)
    } catch (cause) {
      state.primary = {
        cause,
        stage: 'precondition',
        sourceStepIndexes: precondition.sourceStepIndexes,
      }
      return
    }
  }

  for (const [actionIndex, action] of program.actions.entries()) {
    try {
      await runAction(options, state, action, actionIndex)
    } catch (cause) {
      state.primary = {
        cause,
        stage: 'ddl',
        actionIndex,
        sourceStepIndexes: action.sourceStepIndexes,
      }
      return
    }
  }
}

/** Both the request and the application transaction need a freshly permitted program. */
async function prepareProgram(
  options: MigrationRuntimeOptions,
  state: State,
): Promise<MigrationProgram | undefined> {
  if (state.primary) return

  try {
    assertNotAborted(options, 'introspection')
    const program = await options.prepare()
    assertNotAborted(options, 'introspection')
    validateProgram(program)
    return program
  } catch (cause) {
    state.primary = {
      cause,
      stage:
        isErrorTag(cause, 'MigrationError') && cause.stage
          ? cause.stage
          : cause instanceof MigrationOwnershipSchemaError
            ? 'planning'
            : 'introspection',
    }
  }
}

/**
 * Checks referential integrity, storage integrity and desired-state convergence before
 * commit.
 */
async function validateFinalState(
  options: MigrationRuntimeOptions,
  state: State,
  program: MigrationProgram,
): Promise<void> {
  if (state.primary) return

  try {
    assertNotAborted(options, 'validation')
    const foreign = await options.executor.execute(
      {
        sql: 'pragma main.foreign_key_check',
        params: [],
      },
      { source: 'catalog' },
    )

    if (foreign.length) throw new InvariantError('SQLite foreign_key_check failed')

    const integrity = await options.executor.execute(
      {
        sql: 'pragma main.integrity_check',
        params: [],
      },
      { source: 'catalog' },
    )

    if (
      integrity.length !== 1 ||
      (integrity[0] as { integrity_check?: unknown }).integrity_check !== 'ok'
    )
      throw new InvariantError('SQLite integrity_check failed')

    await options.validate?.()
  } catch (cause) {
    state.primary = {
      cause,
      stage: 'validation',
      sourceStepIndexes: [
        ...new Set(program.actions.flatMap((action) => action.sourceStepIndexes)),
      ].sort((left, right) => left - right),
    }
  }
}

/** Observe cancellation between storage inspection and any subsequent write. */
function historyExecutor(options: MigrationRuntimeOptions): Executor {
  return {
    execute(query, context) {
      assertNotAborted(options, 'history')
      return options.executor.execute(query, context)
    },
    run(query, context) {
      assertNotAborted(options, 'history')
      return options.executor.run(query, context)
    },
  }
}

/** Reject a stale reservation or changed plan before any application action. */
async function prepareAndExecute(
  options: MigrationRuntimeOptions,
  state: State,
): Promise<void> {
  if (state.primary) return

  try {
    if (options.history && !(await options.history.isCurrent(historyExecutor(options)))) {
      throw new MigrationError({
        message:
          'SQLite migration history reservation was superseded. Replan before retrying.',
        stage: 'history',
        retryable: true,
      })
    }

    const program = await prepareProgram(options, state)

    if (!program) return

    options.history?.assertPrepared(program)
    await executeProgram(options, state, program)
    await validateFinalState(options, state, program)
  } catch (cause) {
    state.primary = { cause, stage: 'history' }
  }
}

/** Attempts commit once and marks uncertain acknowledgement without rollback. */
async function attemptCommit(
  options: MigrationRuntimeOptions,
  state: State,
): Promise<void> {
  try {
    assertNotAborted(options, 'commit')
    state.commitAttempted = true
    await run(options, 'commit')
    state.committed = true
    state.transactionOpen = false
  } catch (cause) {
    if (state.commitAttempted) {
      state.uncertain = true
      state.transactionOpen = false
      options.discard()
    }

    state.primary = { cause, stage: 'commit' }
  }
}

/** A commit failure crosses the outcome boundary; rollback is then unsafe. */
async function finishTransaction(
  options: MigrationRuntimeOptions,
  state: State,
): Promise<void> {
  if (!state.transactionOpen) return
  if (!state.primary) await attemptCommit(options, state)
  if (state.committed || state.uncertain) return

  try {
    await run(options, 'rollback')
    state.rollbackAcknowledged = true
    state.transactionOpen = false
  } catch (cause) {
    state.uncertain = true
    state.transactionOpen = false
    state.cleanupFailures.push({ stage: 'rollback', cause })
    options.discard()
  }
}

/** Restores busy policy only while the native session remains safe to use. */
async function restoreBusyTimeout(
  options: MigrationRuntimeOptions,
  state: State,
): Promise<void> {
  if (
    state.busyTimeout === undefined ||
    state.uncertain ||
    options.signal?.aborted ||
    state.transactionOpen
  )
    return

  try {
    await run(options, `pragma busy_timeout=${state.busyTimeout}`, 'coordination')
  } catch (cause) {
    state.cleanupFailures.push({ stage: 'sessionCleanup', cause })
    options.discard()
  }
}

/** Restores the original FK policy only after a known commit or rollback acknowledgement. */
async function restoreForeignKeys(
  options: MigrationRuntimeOptions,
  state: State,
): Promise<void> {
  if (
    state.foreignKeys === undefined ||
    state.uncertain ||
    options.signal?.aborted ||
    state.transactionOpen
  )
    return

  try {
    await run(options, `pragma foreign_keys=${state.foreignKeys}`)

    if ((await readForeignKeys(options)) !== state.foreignKeys)
      throw new InvariantError('SQLite FK policy restoration failed')
  } catch (cause) {
    state.cleanupFailures.push({ stage: 'sessionCleanup', cause })
    options.discard()
  }
}

/** Only application writes and their acknowledgement affect the migration outcome. */
function applicationEffect(state: State) {
  if (state.committed) return state.attemptedActions ? 'applied' : 'unchanged'

  if (state.commitAttempted || (state.attemptedActions && !state.rollbackAcknowledged))
    return 'unknown'

  return state.attemptedActions ? 'rolledBack' : 'unchanged'
}

/** Classifies the known effect and preserves primary and cleanup evidence. */
function outcome(state: State): { outcome: 'applied' | 'unchanged' } {
  const success = state.committed && state.attemptedActions ? 'applied' : 'unchanged'

  if (state.primary) {
    const effect = applicationEffect(state)

    if (
      isErrorTag(state.primary.cause, 'SchemaError') &&
      effect === 'unchanged' &&
      state.cleanupFailures.length === 0
    )
      throw state.primary.cause

    throw failure(state.primary, effect, state.cleanupFailures)
  }

  if (state.cleanupFailures.length) {
    const cleanup = state.cleanupFailures[0]
    throw failure(
      { cause: cleanup.cause, stage: cleanup.stage },
      success,
      state.cleanupFailures,
    )
  }

  return { outcome: success }
}

/** Each transaction tracks only its own commit and rollback acknowledgements. */
function transactionState(): State {
  return {
    transactionOpen: false,
    attemptedActions: 0,
    committed: false,
    commitAttempted: false,
    rollbackAcknowledged: false,
    uncertain: false,
    cleanupFailures: [],
  }
}

/** An audit failure cannot make an acknowledged migration safe to retry. */
function retainHistoryFailure(state: State, cause: unknown): void {
  if (state.primary) {
    state.cleanupFailures.push({ stage: 'history', cause })
    return
  }

  state.primary = {
    stage: 'history',
    cause: isErrorTag(cause, 'MigrationError')
      ? enrichMigrationError(cause, { stage: 'history', retryable: false })
      : cause,
  }
}

/** Keep audit transaction effects separate while sharing session safety and diagnostics. */
async function writeHistory(
  options: MigrationRuntimeOptions,
  state: State,
  deadline: number,
  write: (executor: Executor) => Promise<void>,
): Promise<boolean> {
  const audit = transactionState()

  // Reservation inherits the first writer lock. Completion reacquires it.
  if (state.transactionOpen) {
    audit.transactionOpen = true
    state.transactionOpen = false
  } else {
    await beginWriter(options, audit, deadline)
  }

  if (!audit.primary) {
    try {
      assertNotAborted(options, 'history')
      await write(historyExecutor(options))
    } catch (cause) {
      audit.primary = { cause, stage: 'history' }
    }
  }

  await finishTransaction(options, audit)

  if (audit.primary) retainHistoryFailure(state, audit.primary.cause)

  state.cleanupFailures.push(...audit.cleanupFailures)
  state.uncertain ||= audit.uncertain
  return audit.committed
}

function completion(state: State): MigrationHistoryCompletion {
  const { primary, committed, attemptedActions } = state
  const indexes = Array.from({ length: attemptedActions }, (_, index) => index)

  if (committed)
    return {
      verified: true,
      outcome: attemptedActions ? 'applied' : 'unchanged',
      completedActions: indexes,
    }

  if (!primary) throw new Error('Missing migration failure after rollback')

  return {
    verified: false,
    outcome: applicationEffect(state),
    stage: failureStage(primary),
    ...(primary.actionIndex === undefined ? {} : { actionIndex: primary.actionIndex }),
    rolledBackActions: indexes,
  }
}

/**
 * Persist the request first, reobserve under the writer lock, then acknowledge the
 * result.
 */
async function executeRecorded(
  options: MigrationRuntimeOptions,
  state: State,
  deadline: number,
  history: MigrationHistoryRecorder,
): Promise<void> {
  const approved = await prepareProgram(options, state)

  if (!approved) return finishTransaction(options, state)

  const reserved = await writeHistory(options, state, deadline, async (executor) => {
    await initializeSqliteHistory(executor)
    await history.reserve(executor, approved)
  })

  if (!reserved) return

  await beginWriter(options, state, deadline)
  await prepareAndExecute(options, state)
  await finishTransaction(options, state)

  if (state.uncertain || (!state.committed && !state.rollbackAcknowledged)) return

  await writeHistory(options, state, deadline, (executor) =>
    history.complete(executor, completion(state)),
  )
}

/** Runs one plan-atomic SQLite migration under BEGIN IMMEDIATE coordination. */
export async function executeSqliteMigration(
  options: MigrationRuntimeOptions,
): Promise<{ outcome: 'applied' | 'unchanged' }> {
  const state = transactionState()
  const deadline =
    performance.now() +
    (options.lockTimeoutMs ?? DEFAULT_SQLITE_MIGRATION_LOCK_TIMEOUT_MS)

  await acquire(options, state, deadline)

  if (options.history) {
    await executeRecorded(options, state, deadline, options.history)
  } else {
    await prepareAndExecute(options, state)
    await finishTransaction(options, state)
  }

  if (options.signal?.aborted) {
    options.discard()

    await options.cancel().catch((cause: unknown) => {
      state.cleanupFailures.push({ stage: 'sessionCleanup', cause })
    })
  }

  await restoreBusyTimeout(options, state)
  await restoreForeignKeys(options, state)
  return outcome(state)
}
