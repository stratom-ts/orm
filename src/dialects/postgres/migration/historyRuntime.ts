import type { MigrationProgram } from '@/ddl/migrationProgram'
import { migrationProgramPhases } from '@/ddl/migrationProgram'
import type { Executor } from '@/query'
import type { MigrationCleanupFailure } from '@/utils/error'
import { InvariantError } from '@/utils/error'

import type { CancellationState, PostgresMigrationRuntimeOptions } from './coordination'
import {
  POSTGRES_MIGRATION_SESSION_CALL_TIMEOUT_MS,
  PostgresMigrationCancellationError,
  runCancellable,
} from './coordination'
import { initializePostgresHistory } from './history'

/** Inspection and mutation are separate physical calls, each subject to cancellation. */
function historyExecutor(
  runtime: PostgresMigrationRuntimeOptions,
  state: CancellationState,
): Executor {
  const call = <T>(operation: () => Promise<T>) => {
    if (state.cancelled || state.sessionUncertain)
      throw new InvariantError('Unsafe PostgreSQL history session')

    return runCancellable({
      operation,
      runtime,
      state,
      stage: 'history',
      timeoutMs: POSTGRES_MIGRATION_SESSION_CALL_TIMEOUT_MS,
      timeoutMessage: 'PostgreSQL history call timed out',
    })
  }

  return {
    execute: (query, controls) => call(() => runtime.executor.execute(query, controls)),
    run: (query, controls) => call(() => runtime.executor.run(query, controls)),
  }
}

/** A failed metadata transaction must not overwrite an application transaction outcome. */
async function rollbackReservation(
  executor: Executor,
  options: PostgresMigrationRuntimeOptions,
  cancellation: CancellationState,
  cleanup: MigrationCleanupFailure[],
): Promise<void> {
  if (cancellation.cancelled || cancellation.sessionUncertain) return

  try {
    await executor.run({ sql: 'rollback', params: [] }, { source: 'lifecycle' })
  } catch (cause) {
    options.discard()
    cancellation.sessionUncertain = true
    cleanup.push({ stage: 'rollback', cause })

    if (cause instanceof PostgresMigrationCancellationError)
      cleanup.push(...cause.cleanupFailures)
  }
}

/**
 * Commit the approved request before application writes. A lost acknowledgement of
 * this commit leaves application effects unchanged, with no further session use.
 */
async function reserveHistory(
  program: MigrationProgram,
  options: PostgresMigrationRuntimeOptions,
  cancellation: CancellationState,
  cleanup: MigrationCleanupFailure[],
): Promise<void> {
  const history = options.history

  if (!history) return

  const executor = historyExecutor(options, cancellation)
  let open = false

  try {
    await executor.run(
      { sql: 'begin isolation level read committed', params: [] },
      { source: 'lifecycle' },
    )

    open = true
    await initializePostgresHistory(options, cancellation)
    await history.reserve(executor, program)
    const first = migrationProgramPhases(program.actions).at(0)

    if (first) await history.progress(executor, { uncertainActions: first.actionIndexes })

    open = false
    await executor.run({ sql: 'commit', params: [] }, { source: 'lifecycle' })
  } catch (cause) {
    if (open) await rollbackReservation(executor, options, cancellation, cleanup)
    else {
      cancellation.sessionUncertain = true
      options.discard()
    }

    throw cause
  }
}

export { historyExecutor, reserveHistory }
