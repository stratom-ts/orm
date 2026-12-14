import { createHash, randomUUID } from 'node:crypto'

import type { Executor } from '@/query'
import { MigrationError } from '@/utils/error'

import type { MigrationCoordinationScopeInput } from '../coordinationScope'
import { createMigrationCoordinationScope } from '../coordinationScope'

type HistoryStorageState = 'missing' | 'ready' | 'incompatible' | 'collision'

/** The database and application partition is independent of the desired schema. */
type HistoryScopeKey = string & { readonly __historyScopeKey: unique symbol }

/** Keep native 64-bit ordinals lossless, including across driver configurations. */
type HistoryReservation = Readonly<{
  scope: HistoryScopeKey
  ordinal: string
  runId: string
}>

/** Only the history codec interprets these serialized, redacted documents. */
type StoredRun = Readonly<{
  ordinal: string
  runId: string
  request: string
  progress: string | null
  completion: string | null
}>

type HistoryRead =
  | Readonly<{ state: Exclude<HistoryStorageState, 'ready'> }>
  | Readonly<{ state: 'ready'; runs: readonly StoredRun[] }>

type StorageDialect = Readonly<{
  /** Select the scope's runs in numeric order, returning lossless text ordinals. */
  readSql: string
  /** Select the newest reservation in the scope, including completed runs. */
  latestSql: string
  /** Insert run ID, scope key and request, returning the assigned ordinal. */
  reserveSql: string
  /** Bind the document, scope key, ordinal and run ID. Only pending rows may change. */
  updateSql(field: 'progress' | 'completion'): string
  inspect(executor: Pick<Executor, 'execute'>): Promise<HistoryStorageState>
}>

/**
 * The caller owns the pinned session and all transaction boundaries. Writes require
 * migration coordination. Reads never initialize storage or acquire a writer lock.
 */
type HistoryStorage = Readonly<{
  inspect: StorageDialect['inspect']
  read(executor: Executor, scope: HistoryScopeKey): Promise<HistoryRead>
  reserve(
    executor: Executor,
    scope: HistoryScopeKey,
    request: string,
  ): Promise<HistoryReservation>
  /** Check after reacquiring the SQLite writer lock, before preparing application DDL. */
  isCurrent(executor: Executor, reservation: HistoryReservation): Promise<boolean>
  /** Each progress document includes all acknowledged phases to date. */
  recordProgress(
    executor: Executor,
    reservation: HistoryReservation,
    progress: string,
  ): Promise<void>
  complete(
    executor: Executor,
    reservation: HistoryReservation,
    completion: string,
  ): Promise<void>
}>

/** A path or application identifier must never become a stored scope or a SQL parameter. */
function historyScopeKey(input: MigrationCoordinationScopeInput): HistoryScopeKey {
  const { database, applicationId } = createMigrationCoordinationScope(input)
  return createHash('sha256')
    .update(JSON.stringify([database.canonicalIdentity, applicationId]))
    .digest('hex') as HistoryScopeKey
}

/** Do not let an unrecognized object become an audit write destination. */
function assertHistoryStorageReady(state: HistoryStorageState): void {
  if (state === 'ready') return

  const reasons = {
    missing: 'is missing',
    collision: 'collides with an unrecognized database object',
    incompatible: 'has an unsupported storage version',
  }

  throw new MigrationError({ message: `Migration history storage ${reasons[state]}` })
}

class InvalidHistoryRecordError extends MigrationError {}

function storageError(): MigrationError {
  return new InvalidHistoryRecordError({ message: 'Invalid migration history record' })
}

function ordinalOf(row: unknown): string {
  if (
    !row ||
    typeof row !== 'object' ||
    !('ordinal' in row) ||
    typeof row.ordinal !== 'string' ||
    !/^[1-9][0-9]*$/.test(row.ordinal)
  )
    throw storageError()

  return row.ordinal
}

/** Reject malformed rows without leaking their contents into diagnostic messages. */
function decodeRun(row: unknown): StoredRun {
  const ordinal = ordinalOf(row)
  const { run_id: runId, request, progress, completion } = row as Record<string, unknown>

  if (
    typeof runId !== 'string' ||
    !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(runId) ||
    typeof request !== 'string' ||
    (progress !== null && typeof progress !== 'string') ||
    (completion !== null && typeof completion !== 'string')
  )
    throw storageError()

  return { ordinal, runId, request, progress, completion }
}

/** Bind the immutable run identity even if a late writer has lost its original place. */
async function updatePending(
  dialect: StorageDialect,
  executor: Executor,
  reservation: HistoryReservation,
  field: 'progress' | 'completion',
  document: string,
): Promise<void> {
  await assertWritable(dialect, executor)
  const count = await executor.run(
    {
      sql: dialect.updateSql(field),
      params: [document, reservation.scope, reservation.ordinal, reservation.runId],
    },
    { source: 'coordination' },
  )

  if (count !== 1)
    throw new MigrationError({
      message: 'Migration history reservation is no longer pending',
    })
}

async function assertWritable(
  dialect: StorageDialect,
  executor: Executor,
): Promise<void> {
  assertHistoryStorageReady(await dialect.inspect(executor))
}

/** A newer completed reservation must also supersede the older pending one. */
async function isCurrent(
  dialect: StorageDialect,
  executor: Executor,
  reservation: HistoryReservation,
): Promise<boolean> {
  await assertWritable(dialect, executor)
  const [latest] = await executor.execute(
    { sql: dialect.latestSql, params: [reservation.scope] },
    { source: 'coordination' },
  )

  if (latest === undefined) return false

  const ordinal = ordinalOf(latest)
  const { run_id, completion } = latest as Record<string, unknown>
  return (
    ordinal === reservation.ordinal && run_id === reservation.runId && completion === null
  )
}

/** Both dialects bind the same documents and preserve the same acknowledgement rules. */
function createHistoryStorage(dialect: StorageDialect): HistoryStorage {
  const { inspect } = dialect
  return {
    inspect,
    async read(executor, scope) {
      const state = await inspect(executor)

      if (state !== 'ready') return { state }

      const rows = await executor.execute(
        { sql: dialect.readSql, params: [scope] },
        { source: 'catalog' },
      )

      return { state, runs: rows.map(decodeRun) }
    },
    async reserve(executor, scope, request) {
      await assertWritable(dialect, executor)
      const runId = randomUUID()
      const rows = await executor.execute(
        { sql: dialect.reserveSql, params: [runId, scope, request] },
        { source: 'coordination' },
      )

      if (rows.length !== 1) throw storageError()

      return { ordinal: ordinalOf(rows[0]), scope, runId }
    },
    isCurrent: (executor, reservation) => isCurrent(dialect, executor, reservation),
    recordProgress: (executor, reservation, progress) =>
      updatePending(dialect, executor, reservation, 'progress', progress),
    complete: (executor, reservation, completion) =>
      updatePending(dialect, executor, reservation, 'completion', completion),
  }
}

export type { HistoryStorage, HistoryStorageState, HistoryReservation, StoredRun }
export {
  assertHistoryStorageReady,
  createHistoryStorage,
  historyScopeKey,
  InvalidHistoryRecordError,
}
