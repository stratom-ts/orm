import type { Dialect, DialectOperations, OperationCommand } from '@/dialects'
import type { OperationCoordinator } from '@/operations/coordinator'
import {
  contextualOperationError,
  operationCommandErrorMessage,
} from '@/operations/errorContext'
import type { Executor } from '@/query'
import type { QueryTracing } from '@/query/observation'
import { QueryError, attempt } from '@/utils/error'

import type { TransactionScope } from './transactionScope'
import {
  bindTransactionCallback,
  createTransactionScope,
  finishTransactionScope,
  scheduleTransactionScope,
  transactionScopeOwnershipError,
} from './transactionScope'
import type { TransactionOptions } from './types'

type TransactionClientContext = {
  coordinator: OperationCoordinator
  dialect: Dialect
  tracing?: QueryTracing
  ensureClientOpen: () => void
}

/** Runs the callback in a root transaction or a savepoint of the current scope. */
async function runClientTransaction<T>(
  context: TransactionClientContext,
  transactionScope: TransactionScope | undefined,
  fn: (scope: TransactionScope) => Promise<T>,
  options?: TransactionOptions,
): Promise<T> {
  context.ensureClientOpen()

  if (transactionScope) {
    const ownershipError = transactionScopeOwnershipError(transactionScope)

    if (ownershipError) throw ownershipError

    if (options !== undefined) {
      throw new QueryError({
        message: 'Transaction options cannot be set inside a nested transaction',
      })
    }
  }

  const resolvedOptions = resolveTransactionOptions(options)
  const callback = bindTransactionCallback(fn)

  return transactionScope
    ? runNestedTransaction(context, transactionScope, callback)
    : runRootTransaction(context, callback, resolvedOptions)
}

/** Validates and copies caller-owned transaction options before work enters the queue. */
function resolveTransactionOptions(options: unknown): TransactionOptions | undefined {
  if (options === undefined) return undefined

  if (
    options !== null &&
    typeof options === 'object' &&
    Reflect.ownKeys(options).every(
      (key) => key === 'isolationLevel' || key === 'behavior',
    )
  ) {
    const isolationLevel =
      'isolationLevel' in options ? options.isolationLevel : undefined

    const behavior = 'behavior' in options ? options.behavior : undefined

    if (isolationLevel === 'serializable' && behavior === undefined) {
      return { isolationLevel: 'serializable' }
    }

    if (behavior === 'immediate' && isolationLevel === undefined) {
      return { behavior: 'immediate' }
    }
  }

  throw new QueryError({
    message:
      'Unsupported transaction options; use isolationLevel: serializable or behavior: immediate',
  })
}

/** Runs a root transaction and retains the callback failure during rollback. */
async function runRootTransaction<T>(
  context: TransactionClientContext,
  fn: (scope: TransactionScope) => Promise<T>,
  options?: TransactionOptions,
): Promise<T> {
  const {
    coordinator,
    dialect: { id: dialectId, operations },
    tracing,
  } = context

  return coordinator.run(async (operation) => {
    await runOperationCommand(
      operation.executor,
      operations,
      { kind: 'begin', ...options },
      dialectId,
    )

    const scope = createTransactionScope(operation)

    try {
      const result = await runTransactionCallback(scope, fn)

      await runOperationCommand(
        operation.executor,
        operations,
        { kind: 'commit' },
        dialectId,
      )

      return result
    } catch (error) {
      const rollback = await attempt(() =>
        runOperationCommand(
          operation.executor,
          operations,
          { kind: 'rollback' },
          dialectId,
        ),
      )

      if (!rollback.ok) operation.discard()

      throw error
    }
  }, tracing)
}

/** Drains queued work and finalizes cursors before commit or savepoint release. */
async function runTransactionCallback<T>(
  scope: TransactionScope,
  fn: (scope: TransactionScope) => Promise<T>,
): Promise<T> {
  const callback = await attempt(() => fn(scope))
  return finishTransactionScope(scope, callback)
}

/** Holds the parent queue slot until the savepoint is released or rolled back. */
async function runNestedTransaction<T>(
  context: TransactionClientContext,
  parent: TransactionScope,
  fn: (scope: TransactionScope) => Promise<T>,
): Promise<T> {
  return scheduleTransactionScope(parent, async () => {
    const savepointId = parent.context.nextSavepointId++
    await executeSavepoint(context, parent, 'createSavepoint', savepointId)

    const scope = createTransactionScope(parent.operation, parent)
    const finalized = await attempt(() => runTransactionCallback(scope, fn))

    if (!finalized.ok)
      return rollbackNestedTransaction(context, parent, savepointId, finalized.error)

    await executeSavepoint(context, parent, 'releaseSavepoint', savepointId)

    return finalized.value
  })
}

/** Preserve the callback failure even when savepoint cleanup fails. */
async function rollbackNestedTransaction(
  context: TransactionClientContext,
  parent: TransactionScope,
  savepointId: number,
  callbackError: unknown,
): Promise<never> {
  if (parent.context.poisoned) throw callbackError

  try {
    await executeSavepoint(context, parent, 'rollbackToSavepoint', savepointId)
    await executeSavepoint(context, parent, 'releaseSavepoint', savepointId)
  } catch {
    // executeSavepoint has already discarded the unusable session.
  }

  throw callbackError
}

/** A failed savepoint command leaves the session unsafe for subsequent work. */
async function executeSavepoint(
  context: TransactionClientContext,
  parent: TransactionScope,
  kind: 'createSavepoint' | 'rollbackToSavepoint' | 'releaseSavepoint',
  id: number,
): Promise<void> {
  const { dialect, tracing } = context
  try {
    await runOperationCommand(
      parent.operation.executor,
      dialect.operations,
      { kind, id },
      dialect.id,
      tracing,
    )
  } catch (error) {
    parent.context.poisoned = true
    parent.operation.discard()
    throw error
  }
}

/** Runs a known session lifecycle command with context from its structured command. */
async function runOperationCommand(
  executor: Executor,
  operations: DialectOperations,
  command: OperationCommand,
  dialectId: string,
  tracing?: QueryTracing,
): Promise<void> {
  const compiled = operations.compile(command)

  try {
    await executor.run(compiled, { source: 'lifecycle', tracing })
  } catch (cause) {
    throw contextualOperationError(
      cause,
      operationCommandErrorMessage(dialectId, command),
    )
  }
}

export { runClientTransaction, runOperationCommand }
