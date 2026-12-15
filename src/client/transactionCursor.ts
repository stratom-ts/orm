import type {
  Dialect,
  CompiledQuery as DialectCompiledQuery,
  DialectOperations,
} from '@/dialects'
import { withOperationCleanupFailure } from '@/operations/cleanup'
import type { Executor } from '@/query'
import type { StreamCursor } from '@/query/cursor'
import { assertFetchCount } from '@/query/cursor'
import { QueryError, isErrorTag } from '@/utils/error'

import type { ScopeCursor, TransactionScope } from './transactionScope'
import {
  runCursorScopeSql,
  scheduleTransactionScope,
  transactionPoisonedError,
  transactionScopeOwnershipError,
} from './transactionScope'

/** Owns one server cursor; only physical calls occupy a transaction queue slot. */
class TransactionCursor implements StreamCursor<unknown>, ScopeCursor {
  private closed = false
  private exhausted = false
  private physicalOpen = false
  private activeCall = false
  private cancellation: Promise<void> | undefined
  private cancellationFailure: { cause: unknown } | undefined
  private closePromise: Promise<void> | undefined

  constructor(
    private readonly scope: TransactionScope,
    private readonly executor: Executor,
    private readonly commands: NonNullable<DialectOperations['cursor']>,
    private readonly name: string,
    private readonly signal?: AbortSignal,
  ) {}

  assertActive(): void {
    this.signal?.throwIfAborted()
    const ownership = transactionScopeOwnershipError(this.scope)

    if (ownership) throw ownership

    if (this.closed || !this.scope.active)
      throw new QueryError({ message: 'Cursor is closed' })

    if (this.scope.context.poisoned) throw transactionPoisonedError()
  }

  private readonly abort = () => {
    if (!this.activeCall) return

    this.scope.context.poisoned = true
    this.scope.operation.discard()
    this.cancellation = this.scope.operation.cancel().catch((cause: unknown) => {
      this.cancellationFailure = { cause }
      this.scope.operation.discard()
    })
  }

  private async physical<T>(call: () => Promise<T>): Promise<T> {
    this.signal?.throwIfAborted()
    this.activeCall = true

    try {
      const value = await call()
      this.signal?.throwIfAborted()
      return value
    } catch (error) {
      this.signal?.throwIfAborted()
      throw error
    } finally {
      this.activeCall = false
      await this.finishCancellation()
    }
  }

  private async finishCancellation(): Promise<void> {
    await this.cancellation

    if (this.cancellationFailure)
      throw withOperationCleanupFailure(
        this.signal?.reason,
        this.cancellationFailure.cause,
      )
  }

  async open(query: DialectCompiledQuery): Promise<this> {
    this.signal?.addEventListener('abort', this.abort, { once: true })

    try {
      await scheduleTransactionScope(this.scope, () =>
        this.physical(async () => {
          query.assertSession?.(this.scope.operation.identity)

          await runCursorScopeSql(this.scope, () =>
            this.executor.run(this.commands.declare(this.name, query)),
          )

          this.physicalOpen = true
          this.scope.cursors.add(this)
        }),
      )

      return this
    } catch (error) {
      this.signal?.removeEventListener('abort', this.abort)

      if (isErrorTag(error, 'DriverError')) this.scope.sqlFailure ??= { cause: error }

      throw error
    }
  }

  private async closePhysical(): Promise<void> {
    if (!this.physicalOpen) return

    this.physicalOpen = false

    if (this.scope.sqlFailure) return

    try {
      await this.executor.run(this.commands.close(this.name))
    } catch (error) {
      this.scope.cursorCleanupFailures.push(error)
      this.scope.context.poisoned = true
      this.scope.operation.discard()
      throw error
    }
  }

  async finish(success: boolean): Promise<void> {
    this.closed = true
    this.signal?.removeEventListener('abort', this.abort)
    this.scope.cursors.delete(this)

    if (success) await this.closePhysical()
  }

  fetch(count: number): Promise<unknown[]> {
    try {
      assertFetchCount(count)
      this.signal?.throwIfAborted()
    } catch (error) {
      return Promise.reject(error)
    }

    if (this.closed)
      return Promise.reject(new QueryError({ message: 'Cursor is closed' }))

    return scheduleTransactionScope(this.scope, () => this.fetchRows(count))
  }

  private async fetchRows(count: number): Promise<unknown[]> {
    this.signal?.throwIfAborted()

    if (this.exhausted) return []

    const rows = await this.physical(() =>
      runCursorScopeSql(this.scope, () =>
        this.executor.execute(this.commands.fetch(this.name, count)),
      ),
    )

    if (rows.length < count) {
      this.exhausted = true
      await this.closePhysical()
      this.signal?.removeEventListener('abort', this.abort)
    }

    return rows
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    if (this.closed) return Promise.resolve()

    const ownership = transactionScopeOwnershipError(this.scope)

    if (ownership) return Promise.reject(ownership)

    this.closed = true

    if (this.scope.context.poisoned)
      return (this.closePromise = this.scope.queue.then(() => this.finish(false)))

    let started = false
    this.closePromise = scheduleTransactionScope(this.scope, () => {
      started = true
      return this.finish(!this.scope.context.poisoned)
    }).catch(async (error: unknown) => {
      if (started || !this.scope.context.poisoned) throw error

      await this.finish(false)
    })
    return this.closePromise
  }
}

async function openTransactionCursor(
  scope: TransactionScope,
  executor: Executor,
  dialect: Dialect,
  query: DialectCompiledQuery,
  signal?: AbortSignal,
): Promise<StreamCursor<unknown>> {
  const { cursor } = dialect.operations

  if (!cursor)
    throw new QueryError({
      message: `The "${dialect.id}" dialect does not support cursors`,
    })

  const name = `stratom_cursor_${scope.context.nextCursorId++}`
  return new TransactionCursor(scope, executor, cursor, name, signal).open(query)
}

export { openTransactionCursor }
