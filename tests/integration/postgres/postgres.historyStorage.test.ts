import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest'

import type { PostgresMigrationRuntimeOptions } from '@/dialects/postgres/migration/coordination'
import {
  PostgresMigrationLockTimeoutError,
  PostgresMigrationSignalAbortedError,
} from '@/dialects/postgres/migration/coordination'
import {
  initializePostgresHistory,
  postgresHistoryStorage as storage,
} from '@/dialects/postgres/migration/history'
import { historyScopeKey } from '@/migrations/history/storage'
import type { Executor } from '@/query'

import { deferred } from '../../helpers/deferredPromise'
import { exerciseHistoryStorage } from '../../helpers/historyStorage'

import { waitForPostgres } from './postgres.setup'
import { createAdminClient } from './postgresIntegration'

// The history schema has a fixed database-wide address, shared by all application IDs.
const database = `stratom_history_${randomUUID().replaceAll('-', '')}`
const scope = historyScopeKey({ dialect: 'postgresql', database })
let first: Client
let second: Client

async function connectIsolated(client: Client) {
  await client.connect()
  const result = await client.query<{ name: string }>('select current_database() as name')

  if (result.rows[0].name !== database) throw new Error('Expected isolated test database')
}

beforeAll(async () => {
  await waitForPostgres()
  const admin = await createAdminClient()
  const url = new URL(process.env.POSTGRESQL_URL!)
  url.pathname = '/' + database
  first = new Client({ connectionString: url.href })
  second = new Client({ connectionString: url.href })
  let created = false
  const close = async () => {
    try {
      await Promise.all([first.end(), second.end()])

      if (created) await admin.query(`drop database "${database}"`)
    } finally {
      await admin.end()
    }
  }

  try {
    await admin.query(`create database "${database}"`)
    created = true

    await connectIsolated(first)
    await connectIsolated(second)
  } catch (error) {
    await close()
    throw error
  }

  return close
})

beforeEach(async () => {
  for (const client of [first, second])
    await client.query('begin isolation level read committed')
})

afterEach(async () => {
  for (const client of [first, second]) await client.query('rollback')
  await first.query('drop schema if exists _stratom_history cascade')
})

function runtime(
  client: Client,
  options: { lockTimeoutMs?: number; signal?: AbortSignal; onTry?: () => void } = {},
): PostgresMigrationRuntimeOptions {
  const executor: Executor = {
    async execute({ sql, params }) {
      const result = await client.query<Record<string, unknown>>(sql, [...params])

      if (sql.includes('pg_try_advisory_xact_lock')) options.onTry?.()

      return result.rows
    },
    async run({ sql, params }) {
      return (await client.query(sql, [...params])).rowCount ?? undefined
    },
  }

  return {
    databaseIdentity: database,
    applicationId: client === first ? 'first' : 'second',
    lockTimeoutMs: options.lockTimeoutMs ?? 5000,
    signal: options.signal,
    executor,
    discard: () => undefined,
    cancel: async () => undefined,
    prepare: async () => {
      throw new Error('Unexpected migration preparation')
    },
  }
}

function initialize(input: PostgresMigrationRuntimeOptions) {
  return initializePostgresHistory(input, { cancelled: false })
}

it('should leave read-only inspection non-creating and propagate denied initialization', async () => {
  const input = runtime(first)
  await first.query('set transaction read only')
  expect(await storage.read(input.executor, scope)).toEqual({ state: 'missing' })
  await expect(initialize(input)).rejects.toMatchObject({ code: '25006' })
  expect(await storage.inspect(runtime(second).executor)).toBe('missing')
})

it('should roll back initialization and reuse verified storage across scopes', async () => {
  const input = runtime(first)
  await initialize(input)
  await first.query('rollback')
  expect(await storage.inspect(input.executor)).toBe('missing')
  await first.query('begin')
  await initialize(input)
  await initialize(input)
  await exerciseHistoryStorage(storage, input.executor)
})

it('should preserve permission failures without creating storage', async () => {
  const input = runtime(first)
  await first.query('set local role pg_read_all_data')
  expect(await storage.inspect(input.executor)).toBe('missing')
  await expect(initialize(input)).rejects.toMatchObject({ code: '42501' })
  expect(await storage.inspect(runtime(second).executor)).toBe('missing')
})

it('should keep acknowledged phase evidence when a later transaction rolls back', async () => {
  const input = runtime(first)
  await initialize(input)
  const run = await storage.reserve(input.executor, scope, 'request')
  await storage.recordProgress(input.executor, run, 'acknowledged')
  await first.query('commit')
  await first.query('begin')
  await storage.complete(input.executor, run, 'uncommitted')
  await first.query('rollback')

  expect(await storage.read(runtime(second).executor, scope)).toMatchObject({
    state: 'ready',
    runs: [{ runId: run.runId, progress: 'acknowledged', completion: null }],
  })
})

it('should distinguish unsupported versions from marker-only impostors', async () => {
  const input = runtime(first)

  await first.query(`create schema _stratom_history;
    create table _stratom_history.runs (ordinal bigint primary key);
    comment on schema _stratom_history is 'stratom:history:v1';
    comment on table _stratom_history.runs is 'stratom:history:v1'`)

  expect(await storage.read(input.executor, scope)).toEqual({ state: 'collision' })
  await expect(initialize(input)).rejects.toMatchObject({ _tag: 'MigrationError' })

  await first.query(`comment on schema _stratom_history is 'stratom:history:v2';
    comment on table _stratom_history.runs is 'stratom:history:v2'`)

  expect(await storage.read(input.executor, scope)).toEqual({ state: 'incompatible' })
  await expect(initialize(input)).rejects.toThrow(/unsupported/)
})

it.each([
  'alter table _stratom_history.runs add column extra text',
  'alter table _stratom_history.runs enable row level security',
  'create index extra on _stratom_history.runs (scope_key)',
  'alter sequence _stratom_history.runs_ordinal_seq cache 2',
  'create rule skip as on update to _stratom_history.runs do instead nothing',
  'create trigger skip before update on _stratom_history.runs for each row execute function suppress_redundant_updates_trigger()',
])('should reject structurally unsafe storage after %s', async (ddl) => {
  const input = runtime(first)
  await initialize(input)
  const run = await storage.reserve(input.executor, scope, 'initial')
  await first.query(ddl)
  expect(await storage.read(input.executor, scope)).toEqual({ state: 'collision' })

  await expect(storage.complete(input.executor, run, 'unsafe')).rejects.toThrow(
    /collides/,
  )

  await expect(initialize(input)).rejects.toMatchObject({ _tag: 'MigrationError' })
})

it('should serialize concurrent initializers across scopes and recheck after commit', async () => {
  const owner = runtime(first)
  await initialize(owner)
  const barrier = deferred()
  const contender = runtime(second, { onTry: barrier.resolve })
  const pending = initialize(contender)
  await Promise.race([barrier.promise, pending])
  await first.query('commit')
  await pending
  expect(await storage.inspect(contender.executor)).toBe('ready')
})

it('should respect the remaining coordination budget even before inspecting storage', async () => {
  const input = { ...runtime(first), lockDeadline: performance.now() - 1 }
  await expect(initialize(input)).rejects.toBeInstanceOf(
    PostgresMigrationLockTimeoutError,
  )

  expect(await storage.inspect(input.executor)).toBe('missing')
})

it('should make one no-wait lock attempt and honor cancellation while contended', async () => {
  await initialize(runtime(first))
  let attempts = 0
  const noWait = runtime(second, {
    lockTimeoutMs: 0,
    onTry: () => {
      attempts++
    },
  })

  await expect(initialize(noWait)).rejects.toBeInstanceOf(
    PostgresMigrationLockTimeoutError,
  )

  expect(attempts).toBe(1)
  const controller = new AbortController()
  const waiting = runtime(second, {
    signal: controller.signal,
    onTry: () => controller.abort(),
  })

  await expect(initialize(waiting)).rejects.toBeInstanceOf(
    PostgresMigrationSignalAbortedError,
  )

  expect(await storage.inspect(waiting.executor)).toBe('missing')
})
