import { expect, it, vi } from 'vitest'

import type { MigrationRuntimeOptions } from '@/ddl/migrationProgram'
import { initializePostgresHistory } from '@/dialects/postgres/migration/history'
import { createHistoryStorage, historyScopeKey } from '@/migrations/history/storage'
import type { Executor } from '@/query'

const identity = {
  dialect: 'sqlite',
  database: 'file:/private/app.sqlite',
  applicationId: 'payments',
}

const scope = historyScopeKey(identity)
const storage = createHistoryStorage({
  readSql: 'read',
  latestSql: 'latest',
  reserveSql: 'reserve',
  updateSql: (field) => field,
  inspect: async () => 'ready',
})

it('should partition by canonical identity without binding the raw path or application identifier', async () => {
  expect(scope).toBe(historyScopeKey({ ...identity }))
  expect(scope).not.toBe(historyScopeKey({ ...identity, dialect: 'postgresql' }))

  expect(scope).not.toBe(
    historyScopeKey({ ...identity, database: 'file:/other/app.sqlite' }),
  )

  expect(scope).not.toBe(historyScopeKey({ ...identity, applicationId: undefined }))

  const execute = vi
    .fn<Executor['execute']>()
    .mockResolvedValue([{ ordinal: '9007199254740993' }])

  const run = vi.fn<Executor['run']>().mockResolvedValue(1)
  const executor = { execute, run }
  const reservation = await storage.reserve(executor, scope, "request 'document'")
  await storage.recordProgress(executor, reservation, 'progress document')
  await storage.complete(executor, reservation, 'completion document')
  expect(reservation.ordinal).toBe('9007199254740993')

  for (const [query] of [...execute.mock.calls, ...run.mock.calls]) {
    expect(query.sql).not.toContain('document')
    expect(query.params).toContain(scope)
    expect(JSON.stringify(query)).not.toContain(identity.database)
    expect(JSON.stringify(query)).not.toContain(identity.applicationId)
  }
})

it.each([null, { ordinal: '0' }, { ordinal: '1', run_id: 'malformed-secret' }])(
  'should reject malformed storage rows without exposing contents (%#)',
  async (row) => {
    const executor = { execute: async () => [row], run: vi.fn<Executor['run']>() }
    await expect(storage.read(executor, scope)).rejects.toMatchObject({
      _tag: 'MigrationError',
      message: 'Invalid migration history record',
    })

    expect(executor.run).not.toHaveBeenCalled()
  },
)

it('should propagate ambiguous writes unchanged without retrying', async () => {
  const failure = new Error('acknowledgement lost')
  const execute = vi.fn<Executor['execute']>().mockRejectedValue(failure)
  const run = vi.fn<Executor['run']>()
  await expect(storage.reserve({ execute, run }, scope, 'request')).rejects.toBe(failure)
  expect(execute).toHaveBeenCalledTimes(1)
  expect(run).not.toHaveBeenCalled()
})

it('should never bootstrap on a previously discarded PostgreSQL session', async () => {
  const executor = {
    execute: vi.fn<Executor['execute']>(),
    run: vi.fn<Executor['run']>(),
  }

  const runtime = {
    databaseIdentity: 'db',
    lockTimeoutMs: 1000,
    executor,
    prepare: vi.fn<MigrationRuntimeOptions['prepare']>(),
    discard: vi.fn<MigrationRuntimeOptions['discard']>(),
    cancel: vi.fn<MigrationRuntimeOptions['cancel']>(),
  }

  await expect(
    initializePostgresHistory(runtime, { cancelled: false, sessionUncertain: true }),
  ).rejects.toMatchObject({ _tag: 'InvariantError' })

  expect(executor.execute).not.toHaveBeenCalled()
  expect(executor.run).not.toHaveBeenCalled()
})
