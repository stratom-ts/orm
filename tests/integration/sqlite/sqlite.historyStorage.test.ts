import nodeSqliteConnector from 'db0/connectors/node-sqlite'
import { afterEach, expect, it } from 'vitest'

import {
  initializeSqliteHistory,
  sqliteHistoryTableName as name,
  sqliteHistoryStorage as storage,
} from '@/dialects/sqlite/migration/history'
import { createDb0NodeSqliteOperationSessionProvider } from '@/dialects/sqlite/operationSession'
import { historyScopeKey } from '@/migrations/history/storage'
import type {
  OperationSession,
  OperationSessionProvider,
} from '@/operations/operationSession'
import type { Executor } from '@/query'

import { exerciseHistoryStorage } from '../../helpers/historyStorage'

import { closeSqliteProviders, createSqliteFileScope } from './sqliteNativeLifetime'

const files = createSqliteFileScope()
const sessions: OperationSession[] = []
const providers: OperationSessionProvider[] = []
const scope = historyScopeKey({
  dialect: 'sqlite',
  database: 'example',
  applicationId: 'a',
})

afterEach(async () => {
  try {
    await closeSqliteProviders(sessions.splice(0), providers.splice(0))
  } finally {
    files.cleanup()
  }
})

/** Uses the same pinned native session for storage and the caller's transactions. */
async function open(path?: string) {
  const connector = nodeSqliteConnector(path ? { path } : { name: ':memory:' })
  const provider = createDb0NodeSqliteOperationSessionProvider(connector)
  providers.push(provider)
  const session = await provider.open()
  sessions.push(session)
  const executor: Executor = {
    execute: (query) => session.query(query),
    run: (query) => session.run(query),
  }

  return { executor, native: await connector.getInstance() }
}

it('should leave a missing history table absent on reads and denied bootstrap', async () => {
  const { native, executor } = await open()
  native.exec('begin immediate; pragma query_only=on')
  expect(await storage.read(executor, scope)).toEqual({ state: 'missing' })

  await expect(initializeSqliteHistory(executor)).rejects.toMatchObject({
    _tag: 'DriverError',
  })

  expect(await storage.inspect(executor)).toBe('missing')
  native.exec('rollback')
})

it('should roll back bootstrap and share the verified table across scopes', async () => {
  const { native, executor } = await open()
  native.exec('begin immediate')
  await initializeSqliteHistory(executor)
  native.exec('rollback')
  expect(await storage.inspect(executor)).toBe('missing')
  native.exec('begin immediate')
  await initializeSqliteHistory(executor)
  await initializeSqliteHistory(executor)
  await exerciseHistoryStorage(storage, executor)
  native.exec('commit')
})

it('should bind storage to main despite shadowing temporary and attached tables', async () => {
  const { native, executor } = await open()
  native.exec(`create temp table "${name}" (x);
    attach database ':memory:' as elsewhere;
    create table elsewhere."${name}" (x);
    begin immediate`)

  await initializeSqliteHistory(executor)
  await storage.reserve(executor, scope, 'first')
  native.exec('commit')

  expect(native.prepare(`select request from "MAIN"."${name}"`).all()).toEqual([
    { request: 'first' },
  ])

  expect(native.prepare(`select * from temp."${name}"`).all()).toEqual([])
  expect(native.prepare(`select * from elsewhere."${name}"`).all()).toEqual([])
})

it.each([
  `create table "${name.toUpperCase()}" (x)`,
  `create view "${name}" as select 1 as x`,
  `create table app (x); create index "${name}" on app (x)`,
  `create table "${name}" (ordinal integer constraint "stratom_history_v1" primary key, request text) strict`,
])('should preserve a colliding object created by %s', async (ddl) => {
  const { native, executor } = await open()
  native.exec(ddl)
  const catalog = () => native.prepare('select * from main.sqlite_schema').all()
  const before = catalog()
  native.exec('begin immediate')
  expect(await storage.read(executor, scope)).toEqual({ state: 'collision' })

  await expect(initializeSqliteHistory(executor)).rejects.toMatchObject({
    _tag: 'MigrationError',
  })

  native.exec('commit')
  expect(catalog()).toEqual(before)
})

it.each([
  `create index extra on "${name}"(run_id)`,
  `create trigger extra before insert on "${name}" begin select raise(ignore); end`,
  `create temp trigger extra after update on "MAIN"."${name.toUpperCase()}" begin select 1; end`,
  `alter table "${name}" add column forged text`,
])('should reject history storage modified by %s', async (ddl) => {
  const { native, executor } = await open()
  native.exec('begin immediate')
  await initializeSqliteHistory(executor)
  native.exec(ddl)
  expect(await storage.read(executor, scope)).toEqual({ state: 'collision' })

  await expect(initializeSqliteHistory(executor)).rejects.toMatchObject({
    _tag: 'MigrationError',
  })

  native.exec('rollback')
})

it('should refuse an unsupported storage version without replacing it', async () => {
  const { native, executor } = await open()
  native.exec('begin immediate')
  await initializeSqliteHistory(executor)
  const definition = native.prepare('select sql from main.sqlite_schema where name = ?')
  const original = definition.get(name) as { sql: string }
  const upgraded = original.sql.replace('stratom_history_v1', 'stratom_history_v2')
  native.exec(`drop table main."${name}"; ${upgraded}`)
  expect(await storage.read(executor, scope)).toEqual({ state: 'incompatible' })

  await expect(initializeSqliteHistory(executor)).rejects.toMatchObject({
    _tag: 'MigrationError',
  })

  expect(definition.get(name)).toEqual({ sql: upgraded })
  native.exec('commit')
})

it('should expose supersession when a second writer reserves before the first reacquires', async () => {
  const path = files.filePath()
  const first = await open(path)
  const second = await open(path)
  first.native.exec('begin immediate')
  await initializeSqliteHistory(first.executor)
  const earlier = await storage.reserve(first.executor, scope, 'earlier')
  expect(() => second.native.exec('begin immediate')).toThrow(/locked/)
  first.native.exec('commit')

  second.native.exec('begin immediate')
  await initializeSqliteHistory(second.executor)
  const later = await storage.reserve(second.executor, scope, 'later')
  expect(await storage.isCurrent(second.executor, later)).toBe(true)
  second.native.exec('commit')

  first.native.exec('begin immediate')
  expect(await storage.isCurrent(first.executor, earlier)).toBe(false)
  await storage.complete(first.executor, earlier, 'superseded')
  first.native.exec('commit')

  expect(await storage.read(second.executor, scope)).toMatchObject({
    state: 'ready',
    runs: [
      { request: 'earlier', completion: 'superseded' },
      { request: 'later', completion: null },
    ],
  })
})

it('should retain a pending request after rollback and reject a late write to modified storage', async () => {
  const { native, executor } = await open()
  native.exec('begin immediate')
  await initializeSqliteHistory(executor)
  const run = await storage.reserve(executor, scope, 'request')
  native.exec('commit; begin immediate')
  await storage.complete(executor, run, 'uncommitted')
  native.exec('rollback')

  expect(await storage.read(executor, scope)).toMatchObject({
    state: 'ready',
    runs: [{ runId: run.runId, completion: null }],
  })

  native.exec(`begin immediate; alter table "${name}" add column extra text`)
  await expect(storage.complete(executor, run, 'late')).rejects.toThrow(/collides/)
  native.exec('rollback')
})
