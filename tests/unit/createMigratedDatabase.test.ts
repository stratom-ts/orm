import { pipe, string } from 'valibot'
import { expect, expectTypeOf, it } from 'vitest'

import type { Db, OperationSessionProvider } from '@/index'
import {
  MigrationError,
  column,
  createDatabase,
  createMigratedDatabase,
  defineTable,
} from '@/index'

import { deferred } from '../helpers/deferredPromise'

import { createPostgresControllableProvider } from './dialects/postgresOperationSessionFixtures'
import { customConnector } from './helpers/operationSessionFixtures'

const Events = defineTable(
  'startup_events',
  { id: pipe(string(), column({ physicalType: { postgresql: 'uuid' } })) },
  { primaryKey: 'id', namespace: [{ role: 'schema', spelling: 'public' }] },
)

function config(operationSessionProvider: OperationSessionProvider) {
  return {
    connector: customConnector('postgresql'),
    operationSessionProvider,
    schemas: [Events] as const,
  }
}

const afterCreate = { name: 'startup_events', idType: 'uuid' } as const

it('should keep createDatabase synchronous and migration-free', async () => {
  const controls = createPostgresControllableProvider()
  const db = createDatabase(config(controls.provider))

  expectTypeOf(db).toEqualTypeOf<Db<readonly [typeof Events]>>()
  await db.close()
  expect(controls.events).toEqual(['provider-closed'])
})

it('should return a typed client only after the migration session is released', async () => {
  const releasing = deferred()
  const finish = deferred()
  const controls = createPostgresControllableProvider({
    afterCreate,
    beforeRelease: async () => {
      releasing.resolve()
      await finish.promise
    },
  })

  const startup = createMigratedDatabase({
    connector: customConnector('postgresql'),
    operationSessionProvider: controls.provider,
    schemas: [Events],
  })

  expectTypeOf(startup).toEqualTypeOf<Promise<Db<readonly [typeof Events]>>>()

  const first = await Promise.race([releasing.promise, startup])
  finish.resolve()
  const db = await startup

  try {
    expect(first).toBeUndefined()
    expect(controls.openCount).toBe(1)
    expect(controls.calls.filter(({ sql }) => /^create table/i.test(sql))).toHaveLength(1)
    expect(controls.closeCount).toBe(0)
    await db.ping()
  } finally {
    await db.close()
  }

  expect(controls.closeCount).toBe(1)
})

it('should restrict startup controls even when callers supply extra options', async () => {
  type Options = NonNullable<Parameters<typeof createMigratedDatabase>[1]>
  expectTypeOf<keyof Options>().toEqualTypeOf<'signal' | 'lockTimeoutMs'>()

  const controls = createPostgresControllableProvider({ afterCreate })
  const options = { lockTimeoutMs: 5_000, statementTimeoutMs: -1 }
  const db = await createMigratedDatabase(config(controls.provider), options)

  await db.close()
  expect(controls.closeCount).toBe(1)
})

it('should close on an invalid lock deadline before opening a session', async () => {
  const controls = createPostgresControllableProvider()

  await expect(
    createMigratedDatabase(config(controls.provider), { lockTimeoutMs: -1 }),
  ).rejects.toMatchObject({ _tag: 'MigrationError', stage: 'lock', outcome: 'unchanged' })

  expect(controls.events).toEqual(['provider-closed'])
})

it('should reject pre-aborted startup without running DDL', async () => {
  const controls = createPostgresControllableProvider()

  await expect(
    createMigratedDatabase(config(controls.provider), { signal: AbortSignal.abort() }),
  ).rejects.toMatchObject({ _tag: 'MigrationError', stage: 'lock', outcome: 'unchanged' })

  expect(controls.calls.some(({ sql }) => /^create table/i.test(sql))).toBe(false)
  expect(controls.closeCount).toBe(1)
})

it('should preserve the original migration error and close without retrying', async () => {
  const failure = new MigrationError({
    message: 'temporary failure',
    stage: 'lock',
    outcome: 'unchanged',
    retryable: true,
  })

  const controls = createPostgresControllableProvider({
    openFailure: { session: 1, value: failure },
  })

  await expect(createMigratedDatabase(config(controls.provider))).rejects.toBe(failure)
  expect(controls.events).toEqual(['lease-opened:1', 'provider-closed'])
})

it('should retain rollback and ordered release and shutdown failures', async () => {
  const ddl = new Error('DDL failed')
  const release = new Error('release failed')
  const shutdown = new Error('shutdown failed')
  const controls = createPostgresControllableProvider({
    beforeCall: async (_session, sql) => {
      if (/^create table/i.test(sql)) throw ddl
    },
    releaseFailure: { session: 1, value: release },
    closeFailure: { value: shutdown },
  })

  await expect(createMigratedDatabase(config(controls.provider))).rejects.toMatchObject({
    _tag: 'MigrationError',
    stage: 'ddl',
    outcome: 'rolledBack',
    actionIndex: 0,
    cause: ddl,
    cleanupFailures: [
      { stage: 'sessionCleanup', cause: release },
      { stage: 'sessionCleanup', cause: shutdown },
    ],
  })

  expect(controls.closeCount).toBe(1)
})

it('should reject readiness when release fails after a successful migration', async () => {
  const release = new Error('release failed')
  const controls = createPostgresControllableProvider({
    afterCreate,
    releaseFailure: { session: 1, value: release },
  })

  await expect(createMigratedDatabase(config(controls.provider))).rejects.toMatchObject({
    _tag: 'MigrationError',
    stage: 'sessionCleanup',
    outcome: 'applied',
    cause: release,
    cleanupFailures: [{ stage: 'sessionCleanup', cause: release }],
  })

  expect(controls.closeCount).toBe(1)
})

it('should keep an unknown commit outcome visible without replaying', async () => {
  const failure = new Error('lost commit acknowledgement')
  const controls = createPostgresControllableProvider({
    afterCreate,
    beforeCall: async (_session, sql) => {
      if (/^commit$/i.test(sql)) throw failure
    },
  })

  await expect(createMigratedDatabase(config(controls.provider))).rejects.toMatchObject({
    _tag: 'MigrationError',
    stage: 'commit',
    outcome: 'unknown',
    cause: failure,
  })

  expect(controls.openCount).toBe(1)

  expect(controls.events.slice(-2)).toEqual([
    'release-finished:1:discard',
    'provider-closed',
  ])
})
