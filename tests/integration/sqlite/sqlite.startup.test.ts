import nodeSqliteConnector from 'db0/connectors/node-sqlite'
import { DatabaseSync } from 'node:sqlite'
import { integer, nullable, number, pipe, string } from 'valibot'
import { afterEach, expect, it } from 'vitest'

import type { OperationSessionProvider } from '@/index'
import {
  createDb0NodeSqliteOperationSessionProvider,
  createMigratedDatabase,
  defineTable,
} from '@/index'

import { deferred } from '../../helpers/deferredPromise'

import { createSqliteFileScope } from './sqliteNativeLifetime'

const files = createSqliteFileScope()
afterEach(files.cleanup)

const Records = defineTable(
  'records',
  { id: pipe(number(), integer()), note: nullable(string()) },
  { primaryKey: 'id' },
)

function config(path: string) {
  return { connector: nodeSqliteConnector({ path }), schemas: [Records] }
}

it('should repair external drift on restart with the same SQLite registrations', async () => {
  const path = files.filePath()

  {
    await using first = await createMigratedDatabase(config(path))
    await first.insert(Records).values({ id: 1, note: 'original' }).execute()
  }

  const external = new DatabaseSync(path)
  try {
    external.exec('alter table records drop column note')
  } finally {
    external.close()
  }

  await using restarted = await createMigratedDatabase(config(path))
  expect(await restarted.from(Records).execute()).toEqual([{ id: 1, note: null }])
})

it('should reject an all-NULL column drop without applying the accompanying addition', async () => {
  const path = files.filePath()
  const external = new DatabaseSync(path)
  try {
    external.exec('create table records(id integer primary key, retired text)')
    external.exec('insert into records(id) values (1)')

    await expect(createMigratedDatabase(config(path))).rejects.toMatchObject({
      _tag: 'MigrationError',
      stage: 'permission',
      outcome: 'unchanged',
    })

    expect(external.prepare('select * from records').all()).toEqual([
      { id: 1, retired: null },
    ])
  } finally {
    external.close()
  }
})

/** Synchronizes competing clients after a real writer lock attempt, including BUSY. */
function observeBegin(path: string, afterAttempt: () => void | Promise<void>) {
  const options = config(path)
  const provider = createDb0NodeSqliteOperationSessionProvider(options.connector)
  const operationSessionProvider: OperationSessionProvider = {
    ...provider,
    async open() {
      const session = await provider.open()
      return {
        ...session,
        async run(query) {
          try {
            return await session.run(query)
          } finally {
            if (/^begin immediate$/i.test(query.sql)) await afterAttempt()
          }
        },
      }
    },
  }

  return { ...options, operationSessionProvider }
}

it('should close timed-out and cancelled SQLite startups and let another waiter proceed', async () => {
  const path = files.filePath()
  const locked = deferred()
  const release = deferred()
  const owner = createMigratedDatabase(
    observeBegin(path, () => {
      locked.resolve()
      return release.promise
    }),
  )

  try {
    await Promise.race([locked.promise, owner])
    const blocked = config(path)
    const timedOut = await blocked.connector.getInstance()

    await expect(
      createMigratedDatabase(blocked, { lockTimeoutMs: 0 }),
    ).rejects.toMatchObject({
      stage: 'lock',
      outcome: 'unchanged',
      retryable: true,
    })

    expect(() => timedOut.prepare('select 1')).toThrow(/not open/)

    const controller = new AbortController()
    const aborting = observeBegin(path, () => controller.abort())
    const cancelled = await aborting.connector.getInstance()

    await expect(
      createMigratedDatabase(aborting, { signal: controller.signal }),
    ).rejects.toMatchObject({
      stage: 'lock',
      outcome: 'unchanged',
      message: expect.stringContaining('aborted') as unknown,
    })

    expect(() => cancelled.prepare('select 1')).toThrow(/not open/)

    await using waiter = await createMigratedDatabase(observeBegin(path, release.resolve))
    expect(await waiter.from(Records).execute()).toEqual([])
  } finally {
    release.resolve()
    await (await owner).close()
  }
})
