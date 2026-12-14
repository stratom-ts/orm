import postgresql from 'db0/connectors/postgresql'
import { string } from 'valibot'
import { afterEach, expect, it, onTestFinished } from 'vitest'

import type { MigrateBuilder, MigrationBaseline, TableHandle } from '@/index'
import {
  createDatabase,
  createDb0PostgresOperationSessionProvider,
  defineTable,
} from '@/index'

import { useHistoryDatabase } from './postgresHistoryDatabase'

const fixture = useHistoryDatabase()
const entries = { id: string(), payload: string() }
const Base = defineTable('items', entries, { primaryKey: 'id' })
const Unique = defineTable('items', entries, {
  primaryKey: 'id',
  indexes: [{ name: 'items_payload_idx', columns: ['payload'], unique: true }],
})

const New = defineTable('extra', { id: string() }, { primaryKey: 'id' })

afterEach(async () => {
  await fixture.first().query('drop table if exists items, extra')
})

/** Inject failures before or after the real command on a pinned native session. */
function client(
  schemas: readonly TableHandle[],
  hooks: { before?: (sql: string) => void; after?: (sql: string) => void } = {},
) {
  const connector = postgresql({ url: fixture.url() })
  const provider = createDb0PostgresOperationSessionProvider(connector)
  const db = createDatabase({
    schemas,
    connector,
    migrationHistory: true,
    operationSessionProvider: {
      ...provider,
      async open() {
        const session = await provider.open()
        return {
          ...session,
          async run(query) {
            hooks.before?.(query.sql)
            const count = await session.run(query)
            hooks.after?.(query.sql)
            return count
          },
        }
      },
    },
  })

  onTestFinished(() => db.close())
  return db
}

async function expectPartialReport(migration: MigrateBuilder, prior: MigrationBaseline) {
  const baseline = await migration.baseline()
  expect(baseline).toMatchObject({
    state: 'uncertain',
    baseline: prior.state === 'verified' ? prior.baseline : null,
    intervening: [
      {
        completion: {
          verified: false,
          outcome: 'partial',
          completedActions: [0],
          actionIndex: 1,
          recovery: { observedValidity: 'invalid', requires: 'inspectAndReplan' },
        },
      },
    ],
  })

  await expect(migration.report()).resolves.toMatchObject({
    status: 'incomplete',
    baseline,
    declared: { differences: [{ kind: 'added', property: 'index' }] },
    drift: { status: 'incomplete', issues: [{ property: 'index' }] },
  })
}

it('should retain the previous baseline and acknowledged phases after a concurrent index leaves invalid residue', async () => {
  const base = client([Base, New])
  await base.runMigrations()
  const prior = await base.migrate().baseline()
  expect(prior.state).toBe('verified')
  const admin = fixture.first()
  await admin.query(
    "drop table extra; insert into items values ('a','same'),('b','same')",
  )

  const migration = client([Unique, New])
    .migrate()
    .concurrentIndexes()
    .allowPartialApplication()

  await expect(migration.execute()).rejects.toMatchObject({ outcome: 'partial' })
  await expectPartialReport(migration, prior)

  const plan = await migration.plan()
  expect(plan.steps.map(({ kind }) => kind)).toEqual(['create_index'])
  const index = plan.steps.find((step) => step.kind === 'create_index')

  if (!index) throw new Error('Expected invalid index recovery')

  await expect(migration.execute()).rejects.toMatchObject({ stage: 'permission' })
  await admin.query("delete from items where id = 'b'")
  await migration.allowFor(index.target, 'repairInvalidIndex').execute()
  const history = await migration.history()
  expect(history.state).toBe('ready')

  if (history.state !== 'ready') throw new Error('Expected readable history')

  expect(history.runs).toHaveLength(3)

  expect(history.runs[2]).toMatchObject({
    request: { plan, actions: [{ repair: 'drop' }, { repair: 'create' }] },
    completion: { verified: true, completedActions: [0, 1] },
  })

  const verified = await migration.baseline()
  expect(verified).toMatchObject({
    state: 'verified',
    baseline: { runId: history.runs[2].runId },
    intervening: [],
  })

  await expect(migration.report()).resolves.toMatchObject({
    status: 'complete',
    baseline: verified,
    declared: { differences: [] },
    drift: { differences: [] },
  })
})

it('should record only the attempted actions after an acknowledged rollback', async () => {
  const migration = client([Base], {
    after(sql) {
      if (/^create table .*items/.test(sql)) throw new Error('private driver detail')
    },
  }).migrate()

  await expect(migration.execute()).rejects.toMatchObject({
    outcome: 'rolledBack',
    stage: 'ddl',
  })

  const history = await migration.history()
  expect(history).toMatchObject({
    state: 'ready',
    runs: [
      {
        completion: {
          verified: false,
          outcome: 'rolledBack',
          completedActions: [],
          rolledBackActions: [0],
        },
      },
    ],
  })

  expect(JSON.stringify(history)).not.toContain('private driver detail')
  expect((await migration.plan()).steps.map(({ kind }) => kind)).toEqual(['create_table'])
})

it('should retain acknowledged application effects when completion cannot be written', async () => {
  const migration = client([Base], {
    before(sql) {
      if (/^update .* set completion =/.test(sql)) throw new Error('completion failed')
    },
  }).migrate()

  await expect(migration.execute()).rejects.toMatchObject({
    stage: 'history',
    outcome: 'applied',
  })

  const reader = client([Base]).migrate()
  await expect(reader.baseline()).resolves.toMatchObject({
    state: 'uncertain',
    baseline: null,
    intervening: [{ progress: { completedActions: [0] }, completion: null }],
  })

  await expect(reader.plan()).resolves.toEqual({ steps: [] })
})

it('should keep a lost commit acknowledgement uncertain until fresh no-op verification', async () => {
  let commits = 0

  const migration = client([Base], {
    after(sql) {
      if (sql === 'commit' && ++commits === 2) throw new Error('acknowledgement lost')
    },
  }).migrate()

  await expect(migration.execute()).rejects.toMatchObject({
    stage: 'commit',
    outcome: 'unknown',
  })

  const retry = client([Base]).migrate()
  const baseline = await retry.baseline()
  expect(baseline).toMatchObject({
    state: 'uncertain',
    baseline: null,
    intervening: [{ progress: { uncertainActions: [0] }, completion: null }],
  })

  await expect(retry.report()).resolves.toMatchObject({
    status: 'unavailable',
    baseline,
    declared: null,
    drift: null,
  })

  await retry.execute()

  await expect(retry.history()).resolves.toMatchObject({
    state: 'ready',
    runs: [
      { completion: null },
      {
        request: { plan: { steps: [] } },
        completion: { verified: true, outcome: 'unchanged' },
      },
    ],
  })
})

it('should compare against the prior verification when a new index commit loses acknowledgement', async () => {
  await client([Base]).runMigrations()
  let commits = 0

  const migration = client([Unique], {
    after(sql) {
      if (sql === 'commit' && ++commits === 2) throw new Error('acknowledgement lost')
    },
  }).migrate()

  await expect(migration.execute()).rejects.toMatchObject({ outcome: 'unknown' })

  await expect(client([Unique]).migrate().report()).resolves.toMatchObject({
    status: 'incomplete',
    baseline: {
      state: 'uncertain',
      baseline: { ordinal: '1' },
      intervening: [{ ordinal: '2', completion: null }],
    },
    declared: { status: 'complete', differences: [{ property: 'index', kind: 'added' }] },
    drift: { status: 'complete', differences: [{ property: 'index', kind: 'extra' }] },
  })
})
