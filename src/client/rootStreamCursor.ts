import type {
  CompiledQuery as DialectCompiledQuery,
  DialectOperations,
  OperationCommand,
} from '@/dialects'
import type { OperationContext, OperationCoordinator } from '@/operations/coordinator'
import type { StreamCursor } from '@/query/cursor'
import { withCursorCleanupFailure } from '@/query/cursor'
import type { QueryTracing } from '@/query/observation'
import type { Attempt } from '@/utils/error'
import { QueryError, attempt } from '@/utils/error'

import { openTransactionCursor } from './transactionCursor'
import { runOperationCommand } from './transactions'
import { createTransactionScope, finishTransactionScope } from './transactionScope'

/** Owns a root stream independently of the consumer's suspended iterator. */
class RootStreamCursor implements StreamCursor<unknown> {
  private cursor: StreamCursor<unknown> | undefined
  private stopped: Attempt<void> | undefined
  private running!: Promise<void>
  private resolveReady!: (cursor: StreamCursor<unknown>) => void
  private rejectReady!: (error: unknown) => void
  private readonly ready = new Promise<StreamCursor<unknown>>((resolve, reject) => {
    this.resolveReady = resolve
    this.rejectReady = reject
  })
  private resolveEnd!: (outcome: Attempt<void>) => void
  private readonly end = new Promise<Attempt<void>>((resolve) => {
    this.resolveEnd = resolve
  })
  private readonly shutdownError = new QueryError({
    message: 'Stream was stopped because the database closed',
  })

  constructor(
    private readonly coordinator: OperationCoordinator,
    private readonly dialectId: string,
    private readonly operations: DialectOperations,
    private readonly signal?: AbortSignal,
    private readonly tracing?: QueryTracing,
  ) {}

  private readonly abort = () => this.stop({ ok: false, error: this.signal?.reason })

  open(query: DialectCompiledQuery): Promise<StreamCursor<unknown>> {
    this.signal?.throwIfAborted()
    this.signal?.addEventListener('abort', this.abort, { once: true })
    this.running = this.coordinator.runStream(
      (operation) => this.run(operation, query),
      async () => {
        this.stop({ ok: false, error: this.shutdownError })
        await this.running
      },
      this.tracing,
    )
    void this.running
      .then(
        () =>
          this.rejectReady(
            this.stopped && !this.stopped.ok
              ? this.stopped.error
              : new QueryError({ message: 'Stream is closed' }),
          ),
        this.rejectReady,
      )
      .finally(() => this.signal?.removeEventListener('abort', this.abort))
    return this.ready
  }

  private stop(outcome: Attempt<void>): void {
    if (this.stopped) return

    this.stopped = outcome
    this.resolveEnd(outcome)
  }

  private async run(
    operation: OperationContext,
    query: DialectCompiledQuery,
  ): Promise<void> {
    if (this.stopped) {
      if (!this.stopped.ok && this.stopped.error !== this.shutdownError)
        throw this.stopped.error

      return
    }

    const begun = await attempt(() =>
      this.command(operation, { kind: 'begin', readOnly: true }),
    )

    if (!begun.ok) {
      operation.discard()
      throw begun.error
    }

    const scope = createTransactionScope(operation)
    const opened = await attempt(() =>
      openTransactionCursor(
        scope,
        operation.executor,
        this.operations,
        query,
        this.signal,
      ),
    )

    if (opened.ok) {
      this.cursor = opened.value
      this.resolveReady(this)
    }

    const outcome = opened.ok ? await this.end : opened
    const finalized = await attempt(() => finishTransactionScope(scope, outcome))
    await this.finishTransaction(operation, finalized)
  }

  private command(operation: OperationContext, command: OperationCommand): Promise<void> {
    return runOperationCommand(
      operation.executor,
      this.operations,
      command,
      this.dialectId,
      this.tracing,
    )
  }

  private async finishTransaction(
    operation: OperationContext,
    outcome: Attempt<void>,
  ): Promise<void> {
    if (outcome.ok) {
      const commit = await attempt(() => this.command(operation, { kind: 'commit' }))

      if (commit.ok) return

      outcome = commit
    }

    const rollback = await attempt(() => this.command(operation, { kind: 'rollback' }))
    let error = outcome.error

    if (!rollback.ok) {
      operation.discard()
      error = withCursorCleanupFailure(error, rollback.error)
    }

    if (error !== this.shutdownError) throw error
  }

  assertActive(): void {
    if (this.stopped)
      throw this.stopped.ok
        ? new QueryError({ message: 'Stream is closed' })
        : this.stopped.error

    this.cursor!.assertActive()
  }

  async fetch(count: number): Promise<unknown[]> {
    try {
      return await this.cursor!.fetch(count)
    } catch (error) {
      this.stop({ ok: false, error })
      const finalized = await attempt(() => this.running)
      throw finalized.ok ? error : withCursorCleanupFailure(error, finalized.error)
    }
  }

  async close(failure?: { cause: unknown }): Promise<void> {
    if (!this.stopped) {
      const cleanup = await attempt(() => this.cursor!.close())
      const outcome: Attempt<void> = cleanup.ok
        ? failure
          ? { ok: false, error: failure.cause }
          : { ok: true, value: undefined }
        : {
            ok: false,
            error: failure
              ? withCursorCleanupFailure(failure.cause, cleanup.error)
              : cleanup.error,
          }

      this.stop(outcome)
    }

    return this.running
  }
}

export { RootStreamCursor }
