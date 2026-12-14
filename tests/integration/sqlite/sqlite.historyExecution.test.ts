import nodeSqliteConnector from 'db0/connectors/node-sqlite'
import { string } from 'valibot'
import { afterEach, expect, it } from 'vitest'

import { createDb0NodeSqliteOperationSessionProvider } from '@/dialects/sqlite/operationSession'
import type { OperationSessionDisposition, OperationSessionProvider } from '@/index'
import { createDatabase, defineTable } from '@/index'

import { createSqliteFileScope } from './sqliteNativeLifetime'

const Records = defineTable('records', { id: string() }, { primaryKey: 'id' })
const files = createSqliteFileScope()
const clients: { close(): Promise<void> }[] = []

afterEach(async () => {
  try {
    await Promise.all(clients.splice(0).map((client) => client.close()))
  } finally {
    files.cleanup()
  }
})

type Hooks = {
  before?(sql: string): void
  after?(sql: string): void | Promise<void>
}

/** Keep real SQLite transactions while injecting the failure at the driver boundary. */
function open(path: string, hooks: Hooks = {}) {
  const connector = nodeSqliteConnector({ path })
  const provider = createDb0NodeSqliteOperationSessionProvider(connector)
  const releases: OperationSessionDisposition[] = []
  const operationSessionProvider: OperationSessionProvider = {
    ...provider,
    async open() {
      const session = await provider.open()
      return {
        ...session,
        async run(query) {
          hooks.before?.(query.sql)
          const result = await session.run(query)
          await hooks.after?.(query.sql)
          return result
        },
        async release(disposition) {
          releases.push(disposition)
          await session.release(disposition)
        },
      }
    },
  }

  const db = createDatabase({
    connector,
    operationSessionProvider,
    schemas: [Records],
    migrationHistory: true,
  })

  clients.push(db)
  return { db, connector, releases }
}

it('should observe without ending a caller-owned transaction or rolling back its writes', async () => {
  const { db, releases } = open(files.filePath())
  await db.runMigrations()
  releases.length = 0
  const abort = new Error('roll back outer transaction')

  await expect(
    db.transaction(async (tx) => {
      await tx.insert(Records).values({ id: 'pending' }).execute()
      const migration = tx.migrate()
      const pending = migration.report()
      migration.renameColumn({ table: Records, from: 'unknown', to: 'absent' })

      expect(await pending).toMatchObject({
        status: 'complete',
        declared: { differences: [] },
        drift: { differences: [] },
      })

      expect(await migration.report()).toMatchObject({
        status: 'incomplete',
        declared: { status: 'unavailable', issues: [{ code: 'invalidRename' }] },
        drift: { status: 'complete', differences: [] },
      })

      expect(await tx.from(Records).execute()).toEqual([{ id: 'pending' }])
      expect(releases).toEqual([])
      throw abort
    }),
  ).rejects.toBe(abort)

  expect(releases).toHaveLength(1)
  expect(await db.from(Records).execute()).toEqual([])
})

it('should leave lost application commit acknowledgement uncertain and replan from storage on retry', async () => {
  let commits = 0
  const path = files.filePath()
  const { db, releases } = open(path, {
    after(sql) {
      if (sql === 'commit' && ++commits === 2) throw new Error('lost acknowledgement')
    },
  })

  await expect(db.runMigrations()).rejects.toMatchObject({
    stage: 'commit',
    outcome: 'unknown',
    retryable: false,
  })

  expect(releases).toEqual(['discard'])
  const retry = open(path).db
  const baseline = await retry.migrate().baseline()
  expect(baseline).toMatchObject({
    state: 'uncertain',
    baseline: null,
  })

  expect(await retry.migrate().report()).toMatchObject({
    status: 'unavailable',
    baseline,
    declared: null,
    drift: null,
  })

  await retry.migrate().execute()

  expect(await retry.migrate().history()).toMatchObject({
    state: 'ready',
    runs: [
      { completion: null },
      {
        request: { plan: { steps: [] } },
        completion: { verified: true, outcome: 'unchanged' },
      },
    ],
  })

  expect((await retry.migrate().baseline()).state).toBe('verified')
})

it.each([
  [true, 'unchanged'],
  [false, 'applied'],
] as const)(
  'should keep acknowledged effects when completion fails on an already matching database = %s',
  async (adopt, outcome) => {
    const path = files.filePath()

    if (adopt) await open(path).db.runMigrations()

    const { db } = open(path, {
      before(sql) {
        if (sql.startsWith('update ') && sql.includes('set completion'))
          throw new Error('storage denied')
      },
    })

    await expect(db.migrate().execute()).rejects.toMatchObject({
      stage: 'history',
      outcome,
      retryable: false,
    })

    expect(await db.migrate().plan()).toEqual({ steps: [] })
    const baseline = await db.migrate().baseline()
    expect(baseline).toMatchObject({
      state: 'uncertain',
      intervening: [{ completion: null }],
    })

    if (baseline.state !== 'uncertain') throw new Error('Expected unverified completion')

    expect(baseline.baseline !== null).toBe(adopt)

    expect(await db.migrate().report()).toMatchObject({
      status: adopt ? 'incomplete' : 'unavailable',
      baseline,
      declared: adopt ? { status: 'complete', differences: [] } : null,
      drift: adopt ? { status: 'complete', differences: [] } : null,
    })
  },
)

it('should retain the later verified reservation when another writer wins the gap', async () => {
  const path = files.filePath()
  const second = open(path).db
  let commits = 0
  const { db } = open(path, {
    async after(sql) {
      if (sql === 'commit' && ++commits === 1) await second.runMigrations()
    },
  })

  await expect(db.migrate().execute()).rejects.toMatchObject({
    stage: 'history',
    outcome: 'unchanged',
    retryable: true,
  })

  const history = await db.migrate().history()
  expect(history).toMatchObject({
    state: 'ready',
    runs: [
      { completion: { verified: false, outcome: 'unchanged' } },
      { completion: { verified: true, outcome: 'applied' } },
    ],
  })

  if (history.state !== 'ready') throw new Error('Expected completed history')

  expect(await db.migrate().baseline()).toMatchObject({
    state: 'verified',
    baseline: { runId: history.runs[1].runId },
    intervening: [],
  })
})

it('should roll back attempted DDL, preserve the previous verification and repair drift on retry', async () => {
  const path = files.filePath()
  const { db: first, connector } = open(path)
  await first.runMigrations()
  const native = await connector.getInstance()
  native.exec('drop table records')
  const { db } = open(path, {
    after(sql) {
      if (/^create table .*"records"/i.test(sql)) throw new Error('application failure')
    },
  })

  await expect(db.migrate().execute()).rejects.toMatchObject({
    stage: 'ddl',
    outcome: 'rolledBack',
    actionIndex: 0,
  })

  const baseline = await db.migrate().baseline()
  expect(baseline).toMatchObject({
    state: 'verified',
    baseline: { ordinal: '1' },
    intervening: [{ completion: { outcome: 'rolledBack', rolledBackActions: [0] } }],
  })

  expect(await db.migrate().report()).toMatchObject({
    status: 'complete',
    baseline,
    declared: { differences: [] },
    drift: { differences: [{ property: 'relation', kind: 'missing' }] },
  })

  expect((await first.migrate().plan()).steps).toMatchObject([{ kind: 'create_table' }])
  await first.runMigrations()

  const verified = await first.migrate().baseline()
  expect(verified).toMatchObject({
    state: 'verified',
    baseline: { ordinal: '3' },
  })

  expect(await first.migrate().report()).toMatchObject({
    status: 'complete',
    baseline: verified,
    drift: { differences: [] },
  })
})
