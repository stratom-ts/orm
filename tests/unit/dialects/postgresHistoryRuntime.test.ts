import { describe, expect, it, vi } from 'vitest'

import type { MigrationHistoryRecorder, MigrationProgram } from '@/ddl/migrationProgram'
import { executePostgresMigration } from '@/dialects/postgres/migration/runtime'
import type { Executor } from '@/query'
import { MigrationError } from '@/utils/error'

import { postgresMigrationProgram } from './postgresMigrationRuntimeFixtures'

const atomic = postgresMigrationProgram()
const concurrent = postgresMigrationProgram({
  atomicity: 'non-atomic',
  actions: [
    atomic.actions[0],
    {
      transaction: 'forbidden',
      sourceStepIndexes: [5],
      statements: [{ sql: 'create index concurrently sample on events(id)', params: [] }],
    },
  ],
})

function fixture(program: MigrationProgram = atomic) {
  const calls: string[] = []
  const discard = vi.fn<() => void>()
  const prepare = vi.fn<() => Promise<MigrationProgram>>().mockResolvedValue(program)
  const validate = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const before = vi.fn<(sql: string) => void>()
  const executor: Executor = {
    async run({ sql }) {
      calls.push(sql)
      before(sql)
      return 1
    },
    async execute({ sql }) {
      if (sql.includes('pg_try_advisory_lock')) return [{ locked: true }]

      if (sql.includes('pg_advisory_unlock')) {
        calls.push('unlock')
        return [{ unlocked: true }]
      }

      if (sql.includes('pg_catalog.obj_description'))
        return [
          {
            namespace_marker: 'stratom:history:v1',
            table_marker: 'stratom:history:v1',
            valid: true,
          },
        ]

      throw new Error('Unexpected query')
    },
  }

  const history = {
    reserve: vi.fn<MigrationHistoryRecorder['reserve']>().mockResolvedValue(undefined),
    isCurrent: vi.fn<MigrationHistoryRecorder['isCurrent']>(),
    assertPrepared: vi.fn<MigrationHistoryRecorder['assertPrepared']>(),
    progress: vi.fn<MigrationHistoryRecorder['progress']>().mockResolvedValue(undefined),
    complete: vi.fn<MigrationHistoryRecorder['complete']>().mockResolvedValue(undefined),
  }

  const execute = (signal?: AbortSignal) =>
    executePostgresMigration({
      executor,
      signal,
      discard,
      prepare,
      validate,
      history,
      databaseIdentity: 'test',
      allowPartialApplication: true,
      cancel: async () => undefined,
    })

  return { calls, before, discard, history, execute, prepare, validate }
}

function registerNoOp() {
  it('should record one request and finalize a no-op under advisory ownership', async () => {
    const test = fixture(postgresMigrationProgram({ actions: [] }))
    test.history.complete.mockImplementation(async () => {
      test.calls.push('completion')
    })

    await expect(test.execute()).resolves.toMatchObject({ outcome: 'unchanged' })

    expect(test.calls).toEqual([
      'begin isolation level read committed',
      'commit',
      'begin isolation level repeatable read',
      'commit',
      'completion',
      'unlock',
    ])

    expect(test.history.reserve).toHaveBeenCalledTimes(1)
    expect(test.prepare).toHaveBeenCalledTimes(2)
    expect(test.validate).toHaveBeenCalledTimes(1)

    expect(test.history.complete.mock.calls[0][1]).toMatchObject({
      outcome: 'unchanged',
      verified: true,
      completedActions: [],
    })
  })
}

function registerChangedProgram() {
  it('should stop before application DDL if the authoritative program changed', async () => {
    const test = fixture()
    test.history.assertPrepared.mockImplementation(() => {
      throw new MigrationError({
        stage: 'precondition',
        message: 'Replan',
        retryable: true,
      })
    })

    await expect(test.execute()).rejects.toMatchObject({
      stage: 'precondition',
      outcome: 'unchanged',
      retryable: true,
    })

    expect(test.calls).not.toContain(atomic.actions[0].statements[0].sql)

    expect(test.history.complete.mock.calls[0][1]).toMatchObject({
      outcome: 'unchanged',
      verified: false,
      stage: 'precondition',
    })
  })
}

function registerLostCommit() {
  it.each([
    [1, 'history', 'unchanged'],
    [2, 'commit', 'unknown'],
  ] as const)(
    'should discard on lost acknowledgement of commit %i without completing history',
    async (number, stage, outcome) => {
      const test = fixture()
      let commits = 0
      test.before.mockImplementation((sql) => {
        if (sql === 'commit' && ++commits === number)
          throw new Error('Lost acknowledgement')
      })

      await expect(test.execute()).rejects.toMatchObject({
        stage,
        outcome,
        retryable: false,
      })

      expect(test.discard).toHaveBeenCalledOnce()
      expect(test.calls.at(-1)).toBe('commit')
      expect(test.history.complete).not.toHaveBeenCalled()

      expect(test.history.progress.mock.calls.map(([, facts]) => facts)).toEqual([
        { uncertainActions: [0] },
      ])
    },
  )
}

function registerCompletionFailure() {
  it.each([true, false])(
    'should keep the known application outcome if completion fails with DDL = %s',
    async (ddl) => {
      const test = fixture(ddl ? atomic : postgresMigrationProgram({ actions: [] }))
      const defect = new Error('completion failure')
      test.history.complete.mockRejectedValue(defect)
      const failure: unknown = await test.execute().catch((error: unknown) => error)
      expect(failure).toMatchObject({
        stage: 'history',
        outcome: ddl ? 'applied' : 'unchanged',
        defect: true,
        completedActions: ddl ? [{ actionIndex: 0 }] : [],
      })

      expect((failure as MigrationError).cause).toBe(defect)
      expect(test.calls).not.toContain('rollback')
      expect(test.calls.at(-1)).toBe('unlock')
    },
  )
}

function registerCancelledCompletion() {
  it('should not suggest retrying after cancellation during audit completion', async () => {
    const test = fixture()
    const controller = new AbortController()
    test.history.complete.mockImplementation(async (executor) => {
      controller.abort()
      await executor.run({ sql: 'unexpected history write', params: [] })
    })

    await expect(test.execute(controller.signal)).rejects.toMatchObject({
      stage: 'history',
      outcome: 'applied',
      retryable: false,
      completedActions: [{ actionIndex: 0 }],
    })

    expect(test.discard).toHaveBeenCalledOnce()
    expect(test.calls.at(-1)).toBe('commit')
  })
}

function registerValidationFailure() {
  it('should retain application validation and rollback evidence when audit completion also fails', async () => {
    const test = fixture()
    const primary = new Error('validation')
    const secondary = new Error('completion')
    test.validate.mockRejectedValue(primary)
    test.history.complete.mockRejectedValue(secondary)
    const failure: unknown = await test.execute().catch((error: unknown) => error)
    expect(failure).toMatchObject({
      stage: 'validation',
      outcome: 'rolledBack',
      defect: true,
      rolledBackActions: [{ actionIndex: 0 }],
      cleanupFailures: [{ stage: 'history', cause: secondary }],
    })

    expect((failure as MigrationError).cause).toBe(primary)

    expect(test.history.progress.mock.calls.at(-1)?.[1]).toEqual({
      completedActions: [],
      rolledBackActions: [0],
    })

    expect(test.history.complete.mock.calls[0][1]).toMatchObject({
      verified: false,
      outcome: 'rolledBack',
    })
  })
}

function registerLostRollback() {
  it('should leave the request incomplete on unacknowledged rollback', async () => {
    const test = fixture()
    test.before.mockImplementation((sql) => {
      if (sql.startsWith('create table') || sql === 'rollback') throw new Error(sql)
    })

    await expect(test.execute()).rejects.toMatchObject({
      stage: 'ddl',
      outcome: 'unknown',
      cleanupFailures: [{ stage: 'rollback' }],
    })

    expect(test.history.progress).toHaveBeenCalledOnce()
    expect(test.history.complete).not.toHaveBeenCalled()
    expect(test.calls.at(-1)).toBe('rollback')
    expect(test.discard).toHaveBeenCalledOnce()
  })
}

function registerProgressFailure() {
  it('should stop after a committed phase when its progress write fails', async () => {
    const test = fixture(concurrent)
    test.history.progress
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('audit failure'))

    await expect(test.execute()).rejects.toMatchObject({
      stage: 'history',
      outcome: 'partial',
      completedActions: [{ actionIndex: 0 }],
    })

    expect(test.calls).not.toContain(concurrent.actions[1].statements[0].sql)
    expect(test.history.complete).not.toHaveBeenCalled()
  })
}

function registerUncertainPhase() {
  it('should preserve committed actions and identify the uncertain concurrent phase after session loss', async () => {
    const test = fixture(concurrent)
    test.prepare
      .mockResolvedValueOnce(concurrent)
      .mockResolvedValueOnce(concurrent)
      .mockResolvedValueOnce(concurrent)
      .mockResolvedValue({ ...concurrent, actions: concurrent.actions.slice(1) })

    test.before.mockImplementation((sql) => {
      if (sql.includes('concurrently')) throw new Error('connection lost')
    })

    await expect(test.execute()).rejects.toMatchObject({
      stage: 'ddl',
      outcome: 'unknown',
      actionIndex: 1,
      completedActions: [{ actionIndex: 0 }],
    })

    expect(test.history.progress.mock.calls.at(-1)?.[1]).toMatchObject({
      completedActions: [0],
      uncertainActions: [1],
    })

    expect(test.history.complete).not.toHaveBeenCalled()
    expect(test.discard).toHaveBeenCalledOnce()
  })
}

describe('PostgreSQL history runtime', () => {
  registerNoOp()
  registerChangedProgram()
  registerLostCommit()
  registerCompletionFailure()
  registerCancelledCompletion()
  registerValidationFailure()
  registerLostRollback()
  registerProgressFailure()
  registerUncertainPhase()
})
