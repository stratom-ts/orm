import { describe, expect, it, vi } from 'vitest'

import type {
  MigrationHistoryRecorder,
  MigrationProgram,
  MigrationRuntimeOptions,
} from '@/ddl/migrationProgram'
import { executeSqliteMigration } from '@/dialects/sqlite/migration/runtime'
import type { Executor } from '@/query'
import { MigrationError } from '@/utils/error'

// The storage suite proves the native definition. Here the caller supplies a ready table.
vi.mock('@/dialects/sqlite/migration/history', () => ({
  initializeSqliteHistory: async () => undefined,
}))

const action = 'create table records (id integer)'

function program(empty: boolean): MigrationProgram {
  return {
    atomicity: 'plan-atomic',
    preconditions: [],
    actions: empty
      ? []
      : [
          {
            sourceStepIndexes: [0],
            transaction: 'required',
            statements: [{ sql: action, params: [] }],
          },
        ],
  }
}

/** Fail selected native acknowledgements without granting extra recovery calls. */
function fixture(empty = false) {
  const calls: string[] = []
  const run = vi.fn<Executor['run']>(async ({ sql }) => {
    calls.push(sql)
    return undefined
  })

  const executor: Executor = {
    async execute({ sql }) {
      if (sql === 'pragma busy_timeout') return [{ timeout: 250 }]
      if (sql === 'pragma foreign_keys') return [{ foreign_keys: 0 }]
      if (sql === 'pragma main.foreign_key_check') return []
      if (sql === 'pragma main.integrity_check') return [{ integrity_check: 'ok' }]

      throw new Error('Unexpected SQL')
    },
    run,
  }

  const history = {
    reserve: vi.fn<MigrationHistoryRecorder['reserve']>(async () => {
      calls.push('reserve')
    }),
    isCurrent: vi.fn<MigrationHistoryRecorder['isCurrent']>().mockResolvedValue(true),
    assertPrepared: vi.fn<MigrationHistoryRecorder['assertPrepared']>(),
    progress: vi.fn<MigrationHistoryRecorder['progress']>(),
    complete: vi.fn<MigrationHistoryRecorder['complete']>(async () => {
      calls.push('complete')
    }),
  }

  const options = {
    executor,
    history,
    databaseIdentity: 'fixture',
    lockTimeoutMs: 0,
    discard: vi.fn<MigrationRuntimeOptions['discard']>(),
    cancel: vi.fn<MigrationRuntimeOptions['cancel']>().mockResolvedValue(undefined),
    prepare: vi
      .fn<MigrationRuntimeOptions['prepare']>()
      .mockResolvedValue(program(empty)),
    validate: vi
      .fn<NonNullable<MigrationRuntimeOptions['validate']>>()
      .mockResolvedValue(undefined),
  }

  const execute = (signal?: AbortSignal) => executeSqliteMigration({ ...options, signal })
  return { calls, history, options, run, execute }
}

function registerWriterBoundaries() {
  it('should hold separate writer transactions for reservation, application and completion', async () => {
    const { calls, execute, history, options } = fixture()
    await expect(execute()).resolves.toEqual({ outcome: 'applied' })
    expect(options.prepare).toHaveBeenCalledTimes(2)
    expect(options.validate).toHaveBeenCalledTimes(1)
    expect(history.assertPrepared).toHaveBeenCalledTimes(1)

    expect(calls.filter((sql) => !sql.startsWith('pragma'))).toEqual([
      'begin immediate',
      'reserve',
      'commit',
      'begin immediate',
      action,
      'commit',
      'begin immediate',
      'complete',
      'commit',
    ])

    expect(history.complete.mock.calls[0][1]).toEqual({
      verified: true,
      outcome: 'applied',
      completedActions: [0],
    })
  })
}

function registerSupersession() {
  it('should stop before reprepare when another writer supersedes a reservation', async () => {
    const { calls, execute, history, options } = fixture()
    history.isCurrent.mockResolvedValue(false)

    await expect(execute()).rejects.toMatchObject({
      stage: 'history',
      outcome: 'unchanged',
      retryable: true,
    })

    expect(options.prepare).toHaveBeenCalledTimes(1)
    expect(calls).not.toContain(action)

    expect(history.complete.mock.calls[0][1]).toMatchObject({
      stage: 'history',
      verified: false,
      outcome: 'unchanged',
    })
  })
}

function registerChangedProgram() {
  it('should reject a changed authoritative program before touching application state', async () => {
    const { calls, execute, history, options } = fixture()
    history.assertPrepared.mockImplementation(() => {
      throw new MigrationError({
        message: 'changed',
        stage: 'precondition',
        retryable: true,
      })
    })

    await expect(execute()).rejects.toMatchObject({
      stage: 'precondition',
      outcome: 'unchanged',
      retryable: true,
    })

    expect(options.prepare).toHaveBeenCalledTimes(2)
    expect(calls).not.toContain(action)

    expect(history.complete.mock.calls[0][1]).toMatchObject({
      stage: 'precondition',
      verified: false,
      outcome: 'unchanged',
    })
  })
}

function registerLostCommit() {
  it.each([
    [1, 'history', 'unchanged'],
    [2, 'commit', 'unknown'],
    [3, 'history', 'applied'],
  ] as const)(
    'should isolate lost commit acknowledgement at transaction %i',
    async (failAt, stage, outcome) => {
      const { calls, execute, history, options, run } = fixture()
      const error = new Error('commit acknowledgement lost')
      let commits = 0
      run.mockImplementation(async ({ sql }) => {
        calls.push(sql)

        if (sql === 'commit' && ++commits === failAt) throw error

        return undefined
      })

      await expect(execute()).rejects.toMatchObject({
        stage,
        outcome,
        cause: error,
        retryable: false,
        defect: true,
      })

      expect(options.discard).toHaveBeenCalledOnce()
      expect(calls.at(-1)).toBe('commit')
      expect(calls).not.toContain('rollback')
      expect(history.complete).toHaveBeenCalledTimes(failAt === 3 ? 1 : 0)
      expect(options.prepare).toHaveBeenCalledTimes(failAt === 1 ? 1 : 2)
    },
  )
}

function registerCompletionFailure() {
  it.each([
    [true, 'unchanged'],
    [false, 'applied'],
  ] as const)(
    'should preserve acknowledged application outcome on completion failure with empty program = %s',
    async (empty, outcome) => {
      const { execute, history, options } = fixture(empty)
      const cause = new Error('audit failure')
      history.complete.mockRejectedValue(cause)

      await expect(execute()).rejects.toMatchObject({
        cause,
        stage: 'history',
        outcome,
        retryable: false,
        defect: true,
      })

      expect(history.complete).toHaveBeenCalledOnce()
      expect(options.discard).not.toHaveBeenCalled()
    },
  )
}

function registerSecondaryFailure() {
  it('should retain the application failure when recording its acknowledged rollback fails', async () => {
    const { execute, history, options } = fixture()
    const cause = Object.freeze(new Error('validation failure'))
    const cleanup = new Error('audit update failed')
    options.validate.mockRejectedValue(cause)
    history.complete.mockRejectedValue(cleanup)
    const error = await execute().catch((reason: unknown) => reason)
    expect(error).toMatchObject({
      stage: 'validation',
      outcome: 'rolledBack',
      defect: true,
      cleanupFailures: [{ stage: 'history', cause: cleanup }],
    })

    expect((error as MigrationError).cause).toBe(cause)

    expect(history.complete.mock.calls[0][1]).toMatchObject({
      verified: false,
      stage: 'validation',
      outcome: 'rolledBack',
      rolledBackActions: [0],
    })
  })
}

function registerLostRollback() {
  it('should discard an uncertain rollback without writing a completion', async () => {
    const { execute, history, options, run } = fixture()
    const cause = new Error('DDL failure')
    const rollback = new Error('rollback failure')
    run.mockImplementation(async ({ sql }) => {
      if (sql === action) throw cause
      if (sql === 'rollback') throw rollback

      return undefined
    })

    await expect(execute()).rejects.toMatchObject({
      cause,
      stage: 'ddl',
      outcome: 'unknown',
      actionIndex: 0,
      cleanupFailures: [{ stage: 'rollback', cause: rollback }],
    })

    expect(history.complete).not.toHaveBeenCalled()
    expect(options.discard).toHaveBeenCalledOnce()
  })
}

function registerCancellation() {
  it('should not perform a storage write after cancellation during inspection', async () => {
    const { execute, history, options, calls } = fixture()
    const controller = new AbortController()
    history.reserve.mockImplementation(async (executor) => {
      controller.abort()
      await executor.run({ sql: 'unsafe insert', params: [] })
    })

    await expect(execute(controller.signal)).rejects.toMatchObject({
      stage: 'history',
      outcome: 'unchanged',
    })

    expect(calls).not.toContain('unsafe insert')
    expect(calls).not.toContain(action)
    expect(options.cancel).toHaveBeenCalledOnce()
    expect(options.discard).toHaveBeenCalledOnce()
  })
}

describe('SQLite history runtime', () => {
  registerWriterBoundaries()
  registerSupersession()
  registerChangedProgram()
  registerLostCommit()
  registerCompletionFailure()
  registerSecondaryFailure()
  registerLostRollback()
  registerCancellation()
})
