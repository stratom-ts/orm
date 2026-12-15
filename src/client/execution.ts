import type { DialectOperations } from '@/dialects'
import type { OperationCoordinator } from '@/operations/coordinator'
import {
  contextualOperationError,
  operationCommandErrorMessage,
} from '@/operations/errorContext'
import type { Executor } from '@/query'
import { QueryError } from '@/utils/error'

import { RootStreamCursor } from './rootStreamCursor'
import { openTransactionCursor } from './transactionCursor'
import type { TransactionScope } from './transactionScope'
import { runCursorScopeSql, scheduleTransactionScope } from './transactionScope'

/** Owns root client execution and shutdown through the operation coordinator. */
function createDatabaseLifecycle(
  coordinator: OperationCoordinator,
  dialectId: string,
  operations: DialectOperations,
): { ensureOpen: () => void; rootExecutor: Executor; close: () => Promise<void> } {
  let closed = false
  let closePromise: Promise<void> | undefined

  /** Asserts that the root database client remains open. */
  const ensureOpen = () => {
    if (closed) {
      throw new QueryError({ message: 'Database has been closed' })
    }
  }

  const rootExecutor = createRootExecutor(coordinator, ensureOpen, dialectId, operations)

  /** Closes the root database client and its operation coordinator. */
  const close = (): Promise<void> => {
    if (coordinator.currentToken()) {
      return Promise.reject(
        new QueryError({
          message:
            'Cannot close the root database client inside an active operation callback',
        }),
      )
    }

    if (closePromise) return closePromise

    closed = true
    return (closePromise = coordinator.close())
  }

  return { ensureOpen, rootExecutor, close }
}

/** Rejects work after client closure or transaction-scope expiration. */
function assertClientOpen(
  ensureOpen: () => void,
  transactionScope: TransactionScope | undefined,
): void {
  if (transactionScope) {
    if (!transactionScope.active) {
      throw new QueryError({ message: 'Transaction client is no longer active' })
    }
  } else {
    ensureOpen()
  }
}

/**
 * Closes a root client and rejects attempts to close transaction clients.
 *
 * @example
 *   await db.close()
 */
function closeClient(
  ensureClientOpen: () => void,
  close: () => Promise<void>,
  transactionScope: TransactionScope | undefined,
): Promise<void> {
  if (transactionScope) {
    try {
      ensureClientOpen()
    } catch (cause) {
      return Promise.reject(cause)
    }

    return Promise.reject(
      new QueryError({ message: 'Transaction clients cannot close the database' }),
    )
  }

  return close()
}

/**
 * Routes query and statement execution through exclusive operation sessions.
 *
 * @param coordinator - Coordinator that serializes root operations and session release.
 * @param ensureOpen - Guard that rejects work after root client shutdown.
 *
 * @returns An executor routing SQL through exclusive root operation sessions.
 */
function createRootExecutor(
  coordinator: OperationCoordinator,
  ensureOpen: () => void,
  dialectId: string,
  operations: DialectOperations,
): Executor {
  return {
    openStreamCursor(query, signal, tracing) {
      ensureOpen()

      if (!operations.cursor)
        throw new QueryError({
          message: 'This dialect does not support PostgreSQL streams',
        })

      return new RootStreamCursor(
        coordinator,
        dialectId,
        operations,
        signal,
        tracing,
      ).open(query)
    },
    /**
     * Executes a row-returning query through the operation coordinator.
     *
     * @param compiled - Compiled SQL, bound parameters, and optional session
     *   preconditions.
     */
    execute(compiled, options) {
      ensureOpen()
      return coordinator.run(({ executor, identity }) => {
        compiled.assertSession?.(identity)
        return executor.execute(compiled, options)
      }, options?.tracing)
    },
    /**
     * Runs a statement through the operation coordinator.
     *
     * @param compiled - Compiled SQL, bound parameters, and optional session
     *   preconditions.
     */
    run(compiled, options) {
      ensureOpen()
      return coordinator.run(({ executor, identity }) => {
        compiled.assertSession?.(identity)
        return executor.run(compiled, options)
      }, options?.tracing)
    },
  }
}

/** Binds executor calls to the transaction queue when the client owns a scope. */
function createClientExecutor(
  executor: Executor,
  scope: TransactionScope | undefined,
  ensureClientOpen: () => void,
  operations: DialectOperations,
): Executor {
  return scope
    ? {
        openCursor: (query, signal) =>
          openTransactionCursor(scope, executor, operations, query, signal),
        /**
         * Executes a row-returning query in the transaction queue.
         *
         * @param compiled - Compiled SQL, bound parameters, and optional session
         *   preconditions.
         */
        execute(compiled, options) {
          ensureClientOpen()
          return scheduleTransactionScope(scope, () => {
            compiled.assertSession?.(scope.operation.identity)
            return runCursorScopeSql(scope, () => executor.execute(compiled, options))
          })
        },
        /**
         * Runs a statement in the transaction queue.
         *
         * @param compiled - Compiled SQL, bound parameters, and optional session
         *   preconditions.
         */
        run(compiled, options) {
          ensureClientOpen()
          return scheduleTransactionScope(scope, () => {
            compiled.assertSession?.(scope.operation.identity)
            return runCursorScopeSql(scope, () => executor.run(compiled, options))
          })
        },
      }
    : {
        openStreamCursor: executor.openStreamCursor?.bind(executor),
        execute(compiled, options) {
          ensureClientOpen()
          return executor.execute(compiled, options)
        },
        run(compiled, options) {
          ensureClientOpen()
          return executor.run(compiled, options)
        },
      }
}

/**
 * Checks database connectivity with a trivial query.
 *
 * @example
 *   await db.ping()
 */
async function pingClient(
  clientExecutor: Executor,
  operations: DialectOperations,
  dialectId: string,
  ensureClientOpen: () => void,
): Promise<void> {
  ensureClientOpen()

  const compiled = operations.compile({ kind: 'ping' })
  try {
    await clientExecutor.execute(compiled, { source: 'lifecycle' })
  } catch (cause) {
    throw contextualOperationError(
      cause,
      operationCommandErrorMessage(dialectId, { kind: 'ping' }),
    )
  }
}

export {
  assertClientOpen,
  closeClient,
  createClientExecutor,
  createDatabaseLifecycle,
  pingClient,
}
