import postgresql from 'db0/connectors/postgresql'
import { nullable, string } from 'valibot'
import { beforeAll, expect, it, vi } from 'vitest'

import type { OperationSession } from '@/index'
import {
  createDb0PostgresOperationSessionProvider,
  createMigratedDatabase,
  defineTable,
} from '@/index'

import { deferred } from '../../helpers/deferredPromise'

import { waitForPostgres } from './postgres.setup'
import { quoteIdentifier, withPostgresDatabase } from './postgresIntegration'

const Records = defineTable(
  'startup_records',
  { id: string(), label: nullable(string()) },
  { primaryKey: 'id' },
)

beforeAll(waitForPostgres)

/** Each startup owns a separate connection to the same isolated namespace. */
function startupConfig(
  schema: string,
  hooks: { beforeCreate?: () => Promise<void>; afterLockAttempt?: () => void } = {},
) {
  const connector = postgresql({ url: process.env.POSTGRESQL_URL! })
  const provider = createDb0PostgresOperationSessionProvider(connector)
  return {
    connector,
    schemas: [Records],
    applicationId: schema,
    defaultNamespace: [{ role: 'schema' as const, spelling: schema }],
    operationSessionProvider: {
      nativeTransactions: true as const,
      async open(): Promise<OperationSession> {
        const session = await provider.open()
        return {
          ...session,
          async query(query) {
            const rows = await session.query(query)

            if (/pg_try_advisory_lock/i.test(query.sql)) hooks.afterLockAttempt?.()

            return rows
          },
          async run(query) {
            if (/^create table/i.test(query.sql)) await hooks.beforeCreate?.()

            return session.run(query)
          },
        }
      },
      close: vi.fn<() => Promise<void>>(() => provider.close()),
    },
  }
}

it('should repair drift on restart and reject a mixed plan that drops an all-NULL column', async () => {
  await withPostgresDatabase([], async ({ schema, admin }) => {
    const table = `${quoteIdentifier(schema)}."startup_records"`

    {
      await using initial = await createMigratedDatabase(startupConfig(schema))

      await initial
        .insert(Records)
        .values({ id: 'kept', label: 'before drift' })
        .execute()
    }

    await admin.query(`alter table ${table} drop column label`)

    {
      await using repaired = await createMigratedDatabase(startupConfig(schema))

      expect(await repaired.from(Records).execute()).toEqual([
        { id: 'kept', label: null },
      ])
    }

    await admin.query(`alter table ${table} rename column label to obsolete`)
    const blocked = startupConfig(schema)
    await expect(createMigratedDatabase(blocked)).rejects.toMatchObject({
      _tag: 'MigrationError',
      stage: 'permission',
      outcome: 'unchanged',
      retryable: false,
    })

    expect(blocked.operationSessionProvider.close).toHaveBeenCalledOnce()

    expect((await admin.query(`select * from ${table}`)).rows).toEqual([
      { id: 'kept', obsolete: null },
    ])
  })
})

it('should close timed-out and cancelled startups while a waiting instance can still become ready', async () => {
  await withPostgresDatabase([], async ({ schema }) => {
    const creating = deferred()
    const release = deferred()
    const first = createMigratedDatabase(
      startupConfig(schema, {
        beforeCreate() {
          creating.resolve()
          return release.promise
        },
      }),
    )

    try {
      await Promise.race([creating.promise, first])
      const failure = {
        _tag: 'MigrationError',
        stage: 'lock',
        outcome: 'unchanged',
        retryable: true,
      }

      const timedOut = startupConfig(schema)
      await expect(
        createMigratedDatabase(timedOut, { lockTimeoutMs: 0 }),
      ).rejects.toMatchObject(failure)

      expect(timedOut.operationSessionProvider.close).toHaveBeenCalledOnce()

      const controller = new AbortController()
      const cancelled = startupConfig(schema, {
        afterLockAttempt: () => controller.abort(),
      })

      await expect(
        createMigratedDatabase(cancelled, { signal: controller.signal }),
      ).rejects.toMatchObject({
        ...failure,
        message: expect.stringMatching(/aborted/i) as unknown,
      })

      expect(cancelled.operationSessionProvider.close).toHaveBeenCalledOnce()

      const waiting = startupConfig(schema, { afterLockAttempt: release.resolve })
      await using ready = await createMigratedDatabase(waiting)
      expect(await ready.from(Records).execute()).toEqual([])
    } finally {
      release.resolve()
      await (await first).close()
    }
  })
})
