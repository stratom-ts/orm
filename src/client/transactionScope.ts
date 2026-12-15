import { AsyncLocalStorage } from 'node:async_hooks'

import type { OperationContext } from '@/operations/coordinator'
import { withCursorCleanupFailure } from '@/query/cursor'
import type { Attempt } from '@/utils/error'
import { QueryError, attempt, isErrorTag } from '@/utils/error'

type TransactionContext = {
  nextCursorId: number
  nextSavepointId: number
  poisoned: boolean
}

type TransactionScope = {
  active: boolean
  context: TransactionContext
  operation: OperationContext
  parent: TransactionScope | undefined
  cursors: Set<ScopeCursor>
  cursorCleanupFailures: unknown[]
  sqlFailure?: { cause: unknown }
  queue: Promise<void>
}

type ScopeCursor = { finish(success: boolean): Promise<void> }

/** Savepoints share the session and counters, but own their queue and cursors. */
function createTransactionScope(
  operation: OperationContext,
  parent?: TransactionScope,
): TransactionScope {
  return {
    active: true,
    context: parent?.context ?? { nextCursorId: 1, nextSavepointId: 1, poisoned: false },
    operation,
    parent,
    cursors: new Set(),
    cursorCleanupFailures: [],
    queue: Promise.resolve(),
  }
}

type TransactionScopeFrame = {
  readonly scope: TransactionScope
  readonly parent: TransactionScopeFrame | undefined
}

let activeTransactionScope: AsyncLocalStorage<TransactionScopeFrame> | undefined

/** Creates the shared async context only when server operations need it. */
function getActiveTransactionScope(): AsyncLocalStorage<TransactionScopeFrame> {
  return (activeTransactionScope ??= new AsyncLocalStorage<TransactionScopeFrame>())
}

/** Capture the caller's scope before the transaction waits for its session or queue. */
function bindTransactionCallback<T>(
  fn: (scope: TransactionScope) => Promise<T>,
): (scope: TransactionScope) => Promise<T> {
  const storage = getActiveTransactionScope()
  const parent = storage.getStore()

  return (scope) => storage.run({ scope, parent }, () => fn(scope))
}

/**
 * Checks whether one transaction scope is nested beneath another.
 *
 * @param candidate - Scope that may be a descendant.
 * @param ancestor - Potential ancestor scope.
 */
function isDescendantScope(
  candidate: TransactionScope,
  ancestor: TransactionScope,
): boolean {
  let scope: TransactionScope | undefined = candidate.parent

  while (scope) {
    if (scope === ancestor) return true

    scope = scope.parent
  }

  return false
}

/**
 * Describes work attempted from the wrong nested transaction scope.
 *
 * @param scope - Transaction scope requested by the caller.
 *
 * @returns An error describing access outside the owning transaction scope.
 */
function transactionScopeOwnershipError(scope: TransactionScope): QueryError | undefined {
  let frame = getActiveTransactionScope().getStore()
  while (frame) {
    if (
      frame.scope.active &&
      frame.scope !== scope &&
      isDescendantScope(frame.scope, scope)
    ) {
      return new QueryError({
        message:
          'Cannot use an ancestor transaction client inside a nested transaction callback; use the nested callback client instead',
      })
    }

    frame = frame.parent
  }

  return undefined
}

/** Creates the error reported after failed savepoint cleanup poisons a transaction. */
function transactionPoisonedError(): QueryError {
  return new QueryError({
    message: 'Transaction is no longer usable after savepoint cleanup failed',
  })
}

/**
 * Queues work on a transaction scope while enforcing scope ownership.
 *
 * @param scope - Transaction scope that owns the operation.
 * @param operation - Asynchronous work to schedule.
 */
function scheduleTransactionScope<T>(
  scope: TransactionScope,
  operation: () => Promise<T>,
): Promise<T> {
  const ownershipError = transactionScopeOwnershipError(scope)

  if (ownershipError) return Promise.reject(ownershipError)

  if (!scope.active) {
    return Promise.reject(
      new QueryError({ message: 'Transaction client is no longer active' }),
    )
  }

  const previous = scope.queue
  let finish!: () => void
  scope.queue = new Promise<void>((resolve) => {
    finish = resolve
  })

  return (async () => {
    await previous

    try {
      if (!scope.active) {
        throw new QueryError({ message: 'Transaction client is no longer active' })
      }

      if (scope.context.poisoned) throw transactionPoisonedError()

      return await operation()
    } finally {
      finish()
    }
  })()
}

/**
 * Waits until all work queued on a transaction scope has settled.
 *
 * @param scope - Transaction scope to drain.
 */
async function drainTransactionScope(scope: TransactionScope): Promise<void> {
  for (;;) {
    const tail = scope.queue
    await tail

    if (scope.queue === tail) return
  }
}

/** Native failures with open cursors require rollback instead of CLOSE. */
async function runCursorScopeSql<T>(
  scope: TransactionScope,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (scope.cursors.size && isErrorTag(error, 'DriverError'))
      scope.sqlFailure ??= { cause: error }

    throw error
  }
}

/** Combines callback and owned cleanup failures once, before commit or savepoint release. */
async function finishTransactionScope<T>(
  scope: TransactionScope,
  callback: Attempt<T>,
): Promise<T> {
  await drainTransactionScope(scope)
  scope.active = false
  let outcome = callback

  if (outcome.ok && scope.sqlFailure)
    outcome = { ok: false, error: scope.sqlFailure.cause }

  for (const cursor of scope.cursors) {
    const cleanup = await attempt(() =>
      cursor.finish(outcome.ok && !scope.context.poisoned),
    )

    if (!cleanup.ok && !scope.cursorCleanupFailures.includes(cleanup.error))
      scope.cursorCleanupFailures.push(cleanup.error)
  }

  for (const failure of scope.cursorCleanupFailures) {
    outcome = {
      ok: false,
      error: outcome.ok ? failure : withCursorCleanupFailure(outcome.error, failure),
    }
  }

  if (!outcome.ok) throw outcome.error
  if (scope.context.poisoned) throw transactionPoisonedError()

  return outcome.value
}

export type { ScopeCursor, TransactionScope }
export {
  bindTransactionCallback,
  createTransactionScope,
  finishTransactionScope,
  runCursorScopeSql,
  scheduleTransactionScope,
  transactionPoisonedError,
  transactionScopeOwnershipError,
}
