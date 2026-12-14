import { isDeepStrictEqual } from 'node:util'

import type { Dialect } from '@/dialects/types'
import type { NamespaceContext } from '@/migrations/canonicalRelationIdentity'
import type { HistoryReservation } from '@/migrations/history/storage'
import { InvalidHistoryRecordError, historyScopeKey } from '@/migrations/history/storage'
import { resolveMigrationOwnership } from '@/migrations/migrationOwnership'
import { withOperationCleanupFailure } from '@/operations/cleanup'
import type { Executor } from '@/query'
import { InvariantError, MigrationError, attempt } from '@/utils/error'

import { lowerDesiredSchema } from './desiredSchema'
import { checkDesiredSchemaCompatibility } from './desiredSchemaCompatibility'
import { projectDesiredSchemaSnapshot } from './desiredSchemaSnapshot'
import type { DesiredSchemaSnapshot } from './desiredSchemaSnapshotTypes'
import type {
  MigrateBuilder,
  MigrateBuilderOptions,
  MigrationPolicyProfile,
} from './migrate'
import {
  decodeHistory,
  encodeCompletion,
  encodeProgress,
  encodeRequest,
} from './migrationHistoryCodec'
import type {
  MigrationBaseline,
  MigrationHistory,
  MigrationHistoryRun,
} from './migrationHistoryTypes'
import type { PlannedMigration } from './migrationPlan'
import type { MigrationHistoryRecorder, MigrationProgram } from './migrationProgram'

type HistorySession = Readonly<{
  dialect: Dialect
  databaseIdentity: string
  applicationId?: string
}>

function historyAccess({ dialect, databaseIdentity, applicationId }: HistorySession) {
  const history = dialect.migration.history

  if (!history)
    throw new MigrationError({
      message: 'Migration history is unsupported for this dialect',
      stage: 'history',
      outcome: 'unchanged',
    })

  const scope = historyScopeKey({
    dialect: dialect.id,
    database: databaseIdentity,
    applicationId,
  })

  return { ...history, scope }
}

/** Capture from the exact resolved registrations used for execution or a pinned read. */
function currentSnapshot(
  options: MigrateBuilderOptions,
  dialect: Dialect,
  namespaceContext: NamespaceContext,
  planned?: PlannedMigration,
): DesiredSchemaSnapshot {
  const { schemas, defaultNamespace: registrationDefault, migrationOwnership } = options
  const { planning } = options.migration
  const { columnNames } = planning

  if (!columnNames) throw new InvariantError('Missing migration history column mapping')

  const identities =
    planned?.identities ??
    planning.identity.create({ context: namespaceContext, registrationDefault })

  const tables = planned
    ? schemas.map((handle) => {
        const table = planned.desiredTables.get(
          identities.resolve(handle.getTableMetadata().relation),
        )

        if (!table) throw new InvariantError('Missing migration history registration')

        return table
      })
    : lowerDesiredSchema(schemas, identities, planning.schema, undefined, columnNames)
        .tables

  return projectDesiredSchemaSnapshot({
    dialect,
    identities,
    tables,
    columnNames,
    profile: planned?.profile ?? {
      identityAdapter: planning.identity.id,
      namespaceContext,
      registrationDefault,
    },
    ownership: resolveMigrationOwnership(schemas, migrationOwnership ?? [], identities),
  })
}

function captureRequests(
  options: MigrateBuilderOptions,
  dialect: Dialect,
  policy: MigrationPolicyProfile | undefined,
) {
  const provenance = {
    startedAt: new Date().toISOString(),
    policy: policy ?? ('default' as const),
    concurrentIndexes: !!options.concurrentIndexes,
    allowPartialApplication: !!options.allowPartialApplication,
  }

  const plans = new WeakMap<MigrationProgram, PlannedMigration>()

  const request = (program: MigrationProgram) => {
    const planned = plans.get(program)

    if (!planned) throw new InvariantError('Missing migration history preparation')

    const snapshot = currentSnapshot(
      options,
      dialect,
      planned.profile.namespaceContext,
      planned,
    )

    return encodeRequest(snapshot, planned.plan, program, provenance)
  }

  return {
    request,
    prepared: (program: MigrationProgram, planned: PlannedMigration) => {
      plans.set(program, planned)
    },
  }
}

function createHistoryRecorder(
  options: MigrateBuilderOptions,
  databaseIdentity: string,
  policy: MigrationPolicyProfile | undefined,
):
  | (MigrationHistoryRecorder & {
      prepared(program: MigrationProgram, planned: PlannedMigration): void
    })
  | undefined {
  const { historyDialect: dialect, applicationId } = options

  if (!dialect) return

  const { storage, scope } = historyAccess({ dialect, databaseIdentity, applicationId })
  const { prepared, request } = captureRequests(options, dialect, policy)
  let approved: MigrationProgram
  let reservation: HistoryReservation
  let original: string
  return {
    prepared,
    async reserve(executor, program) {
      original = request(program)
      reservation = await storage.reserve(executor, scope, original)
      approved = program
    },
    assertPrepared(program) {
      if (!isDeepStrictEqual(program, approved) || request(program) !== original)
        throw new MigrationError({
          message: 'Migration changed after history reservation. Inspect and replan.',
          stage: 'precondition',
          outcome: 'unchanged',
          retryable: true,
        })
    },
    isCurrent: (executor) => storage.isCurrent(executor, reservation),
    progress: (executor, facts) =>
      storage.recordProgress(executor, reservation, encodeProgress(facts)),
    complete(executor, facts) {
      const completedActions =
        facts.completedActions ??
        (facts.verified ? approved.actions.map((_, index) => index) : [])

      return storage.complete(
        executor,
        reservation,
        encodeCompletion({ ...facts, completedActions }, approved.actions.length),
      )
    },
  }
}

/** All database access uses the supplied executor. No initialization or session leasing. */
async function readMigrationHistory(
  executor: Executor,
  session: HistorySession,
): Promise<MigrationHistory> {
  const { storage, scope } = historyAccess(session)
  try {
    const result = await storage.read(executor, scope)
    switch (result.state) {
      case 'collision':
        return { state: 'unavailable', reason: 'collision' }
      case 'incompatible':
        return { state: 'incompatible', reason: 'storage' }
      case 'missing':
        return { state: 'missing' }
      case 'ready':
        return decodeHistory(result.runs, session.dialect)
    }
  } catch (cause) {
    if (cause instanceof InvalidHistoryRecordError)
      return { state: 'unavailable', reason: 'invalidRecord' }

    throw cause
  }
}

function uncertain({ completion }: MigrationHistoryRun): boolean {
  return (
    !completion ||
    completion.outcome === 'partial' ||
    completion.outcome === 'unknown' ||
    completion.outcome === 'applied' ||
    !!completion.uncertainActions?.length
  )
}

/** Select by execution ordinal before compatibility so an older success cannot resurface. */
function selectMigrationBaseline(
  history: MigrationHistory,
  current: DesiredSchemaSnapshot,
): MigrationBaseline {
  if (history.state !== 'ready') return history

  const { runs } = history
  let index = runs.length - 1
  while (index >= 0 && !runs[index].completion?.verified) index--
  const intervening = runs.slice(index + 1)
  const unresolved = intervening.some(uncertain)

  if (index < 0)
    return unresolved
      ? { state: 'uncertain', baseline: null, compatibility: null, intervening }
      : { state: 'missing' }

  const baseline = runs[index]
  const compatibility = checkDesiredSchemaCompatibility(
    baseline.request.snapshot,
    current,
  )

  if (!compatibility.baselineScopeCompatible)
    return {
      state: 'incompatible',
      reason: 'scope',
      runId: baseline.runId,
      compatibility,
      intervening,
    }

  return {
    state: unresolved ? 'uncertain' : 'verified',
    baseline,
    compatibility,
    intervening,
  }
}

/** Reporting can resolve its baseline in the very same snapshot as a catalog read. */
async function resolveMigrationBaseline(
  executor: Executor,
  session: HistorySession | undefined,
  current: DesiredSchemaSnapshot,
): Promise<MigrationBaseline> {
  if (!session) return { state: 'disabled' }

  return selectMigrationBaseline(await readMigrationHistory(executor, session), current)
}

/** Root reads own a consistent read transaction. A transaction client retains its own. */
async function withHistoryRead<T>(
  executor: Executor,
  session: HistorySession,
  discard: () => void,
  inTransaction: boolean,
  read: () => Promise<T>,
): Promise<T> {
  if (inTransaction) return read()

  const { beginRead } = historyAccess(session)
  const metadata = { source: 'lifecycle' } as const
  try {
    await executor.run(beginRead, metadata)
  } catch (cause) {
    discard()
    throw cause
  }

  const result = await attempt(read)
  try {
    await executor.run(session.dialect.operations.compile({ kind: 'rollback' }), metadata)
  } catch (cleanup) {
    discard()

    if (!result.ok) throw withOperationCleanupFailure(result.error, cleanup)

    throw cleanup
  }

  if (!result.ok) throw result.error

  return result.value
}

function historyReaders(
  options: MigrateBuilderOptions,
): Pick<MigrateBuilder, 'history' | 'baseline'> {
  const { historyDialect: dialect, applicationId } = options
  function read<T extends MigrationHistory | MigrationBaseline>(
    operation: (
      executor: Executor,
      session: HistorySession,
      context?: NamespaceContext,
    ) => Promise<T>,
  ): Promise<T | { state: 'disabled' }> {
    if (!dialect) return Promise.resolve({ state: 'disabled' })

    return options.runOperation(
      (executor, databaseIdentity, discard, _cancel, context) => {
        const session = { dialect, databaseIdentity, applicationId }
        return withHistoryRead(executor, session, discard, !!options.inTransaction, () =>
          operation(executor, session, context),
        )
      },
    )
  }

  return {
    history: (): Promise<MigrationHistory> => read(readMigrationHistory),
    baseline: (): Promise<MigrationBaseline> =>
      read<MigrationBaseline>(async (executor, session, context) => {
        if (!context) return { state: 'unavailable', reason: 'namespaceContext' }

        return resolveMigrationBaseline(
          executor,
          session,
          currentSnapshot(options, session.dialect, context),
        )
      }),
  }
}

export type { HistorySession }
export {
  createHistoryRecorder,
  currentSnapshot,
  historyReaders,
  resolveMigrationBaseline,
  selectMigrationBaseline,
  withHistoryRead,
}
