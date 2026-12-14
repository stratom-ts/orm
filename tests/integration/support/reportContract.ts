import { tracingChannel } from 'node:diagnostics_channel'
import { nullable, pipe, string } from 'valibot'
import { expect, it } from 'vitest'

import type { CreateDatabaseConfig, MigrateBuilder, QueryEvent } from '@/index'
import { QUERY_CHANNEL, column, defineTable, withTracing } from '@/index'

import type { runHistoryContract } from './historyContract'

type ReportFixture = Pick<
  Parameters<typeof runHistoryContract>[0],
  'client' | 'stored'
> & {
  historyNamespace: NonNullable<CreateDatabaseConfig['defaultNamespace']>
  historyName: string
  exec: (sql: string) => Promise<void>
  storageExists: () => Promise<boolean>
  assertDropProtection: (migration: MigrateBuilder) => Promise<void>
}

const Accounts = defineTable(
  'accounts',
  { id: string(), email: string() },
  { primaryKey: 'id' },
)

const OptionalEmail = defineTable(
  'accounts',
  { id: string(), email: nullable(string()) },
  { primaryKey: 'id' },
)

const Removed = defineTable('accounts', { id: string() }, { primaryKey: 'id' })
const defaults = { schemas: [Accounts], migrationHistory: true }
const email = {
  kind: 'column',
  relation: { relation: { spelling: 'accounts' } },
  column: { spelling: 'email', comparisonKey: 'email' },
}

const missing = { property: 'column', target: email, kind: 'missing' }
const removal = { property: 'column', target: email, kind: 'removed' }
const unchanged = { status: 'complete', differences: [], issues: [] }

/** Check physical attempts as well as persisted rows, including rolled-back writes. */
async function assertReadOnly(
  migration: MigrateBuilder,
  stored?: ReportFixture['stored'],
) {
  const before = await stored?.()
  const events: QueryEvent[] = []
  const channel = tracingChannel(QUERY_CHANNEL)
  const subscribers = {
    start(event: unknown) {
      events.push(event as QueryEvent)
    },
  }

  channel.subscribe(subscribers)

  try {
    const report = await migration.report()

    const enabled = report.baseline.state !== 'disabled'
    expect(events.length > 0).toBe(enabled)
    expect(events.some(({ source }) => source === 'catalog')).toBe(enabled)

    for (const { query, source } of events) {
      expect(['catalog', 'lifecycle']).toContain(source)
      const statement = query.replace(/^\s*--[^\n]*\n/, '')
      expect(statement).toMatch(/^\s*(?:begin|rollback|select|with|pragma|show)\b/i)
    }

    expect(await stored?.()).toEqual(before)

    return report
  } finally {
    channel.unsubscribe(subscribers)
  }
}

function registerObservation({ client, stored, exec, storageExists }: ReportFixture) {
  it('should return disabled and missing reports without initializing storage', async () => {
    const disabled = withTracing(client({ schemas: [Accounts] }))
    const enabled = withTracing(client(defaults))
    for (const [db, state] of [
      [disabled, 'disabled'],
      [enabled, 'missing'],
    ] as const) {
      expect(await assertReadOnly(db.migrate())).toEqual({
        status: 'unavailable',
        baseline: { state },
        declared: null,
        drift: null,
      })

      expect(await storageExists()).toBe(false)
    }
  })

  it('should reobserve drift even when the verified declaration is unchanged', async () => {
    const db = withTracing(client({ ...defaults, schemas: [OptionalEmail] }))
    await db.runMigrations()
    const migration = db.migrate()
    const baseline = await migration.baseline()
    expect(baseline.state).toBe('verified')

    expect(await assertReadOnly(migration, stored)).toMatchObject({
      status: 'complete',
      baseline,
      declared: unchanged,
      drift: unchanged,
    })

    await exec('alter table accounts drop column email')
    const plan = await migration.plan()
    const preview = await migration.dryRun()
    expect(plan.steps).toMatchObject([{ kind: 'add_column', target: email }])

    expect(await assertReadOnly(migration, stored)).toMatchObject({
      status: 'complete',
      baseline,
      declared: unchanged,
      drift: { differences: [missing] },
    })

    expect(await migration.plan()).toEqual(plan)
    expect(await migration.dryRun()).toEqual(preview)
    await migration.execute()
    expect(await migration.plan()).toEqual({ steps: [] })

    expect(await migration.report()).toMatchObject({
      status: 'complete',
      drift: unchanged,
    })
  })
}

function registerRemoval({ client, stored, exec, assertDropProtection }: ReportFixture) {
  it('should report a declared removal without granting permission to discard data', async () => {
    await client(defaults).runMigrations()
    await exec("insert into accounts(id, email) values ('row', 'retained')")
    const migration = withTracing(client({ ...defaults, schemas: [Removed] })).migrate()
    expect(await assertReadOnly(migration, stored)).toMatchObject({
      status: 'complete',
      declared: { differences: [removal] },
      drift: unchanged,
    })

    expect(await migration.plan()).toMatchObject({
      steps: [{ kind: 'drop_column', target: email }],
    })

    await assertDropProtection(migration)

    expect((await migration.plan()).steps).toMatchObject([
      { kind: 'drop_column', target: email },
    ])
  })

  it('should show both removals on one column even when live reconciliation is empty', async () => {
    await client(defaults).runMigrations()
    await exec('alter table accounts drop column email')
    const migration = withTracing(client({ ...defaults, schemas: [Removed] })).migrate()
    expect(await assertReadOnly(migration, stored)).toMatchObject({
      status: 'complete',
      declared: { differences: [removal] },
      drift: { differences: [missing] },
    })

    expect(await migration.plan()).toEqual({ steps: [] })
    expect(await migration.dryRun()).toMatchObject({ actions: [] })
  })
}

function registerDefaults({ client, stored, exec }: ReportFixture) {
  it('should report different changes on one column while preserving unsupported default diagnostics', async () => {
    await client(defaults).runMigrations()
    await exec('alter table accounts drop column email')

    await exec(
      "alter table accounts add column email text not null default 'live-canary'",
    )

    const migration = withTracing(
      client({ ...defaults, schemas: [OptionalEmail] }),
    ).migrate()

    const result = await assertReadOnly(migration, stored)
    expect(result).toMatchObject({
      status: 'complete',
      declared: {
        differences: [{ target: email, property: 'notNull', before: true, after: false }],
      },
      drift: {
        differences: [{ target: email, property: 'databaseDefault', kind: 'changed' }],
      },
    })

    expect(JSON.stringify(result)).not.toContain('live-canary')
    await expect(migration.plan()).rejects.toThrow(/unsupported default change/i)
    await expect(migration.dryRun()).rejects.toThrow(/unsupported default change/i)
    await expect(migration.execute()).rejects.toThrow(/unsupported default change/i)
  })
}

function registerRedaction({ client, stored, exec }: ReportFixture) {
  it('should preserve redaction uncertainty on both comparisons despite equal checksums', async () => {
    const capture = (value: string) => {
      const token = pipe(
        string(),
        column({ databaseDefault: { kind: 'literal', value } }),
      )

      const Secret = defineTable(
        'accounts',
        { id: string(), token },
        { primaryKey: 'id' },
      )

      return withTracing(client({ ...defaults, schemas: [Secret] }))
    }

    await capture('previous-canary').runMigrations()
    const result = await assertReadOnly(capture('current-canary').migrate(), stored)
    const incomplete = {
      status: 'incomplete',
      differences: [],
      issues: [{ code: 'redactedDefault' }],
    }

    expect(result).toMatchObject({
      status: 'incomplete',
      baseline: { state: 'verified' },
      declared: incomplete,
      drift: incomplete,
    })

    expect(JSON.stringify(result)).not.toMatch(/previous-canary|current-canary/)

    await exec('alter table accounts drop column token')
    const removed = withTracing(client({ ...defaults, schemas: [Removed] }))
    const target = { column: { spelling: 'token' } }
    expect(await assertReadOnly(removed.migrate(), stored)).toMatchObject({
      status: 'incomplete',
      declared: {
        ...incomplete,
        differences: [{ kind: 'removed', property: 'column', target }],
      },
      drift: {
        ...incomplete,
        differences: [{ kind: 'missing', property: 'column', target }],
      },
    })
  })
}

const renamed = () =>
  defineTable('accounts', { id: string(), contact: string() }, { primaryKey: 'id' })

const declaredRename = {
  property: 'column',
  kind: 'renamed',
  before: { spelling: 'email' },
  after: { spelling: 'contact' },
}

const declaredMapping = {
  property: 'columnMapping',
  before: { property: 'email' },
  after: { property: 'contact' },
}

function registerRename({ client, stored, exec }: ReportFixture) {
  it('should project explicit rename intent only for declared changes and keep the original drift evidence', async () => {
    await client(defaults).runMigrations()
    const Contact = renamed()
    const db = withTracing(client({ ...defaults, schemas: [Contact] }))
    const rename = (table: typeof Contact) =>
      db.migrate().renameColumn({ table, from: 'email', to: 'contact' })

    const declared = { differences: [declaredRename, declaredMapping] }

    expect(await assertReadOnly(rename(Contact), stored)).toMatchObject({
      status: 'complete',
      declared,
      drift: unchanged,
    })

    await exec('alter table accounts rename column email to contact')
    const drift = {
      differences: [
        {
          property: 'column',
          kind: 'extra',
          target: { column: { spelling: 'contact' } },
        },
        missing,
      ],
    }

    expect(await assertReadOnly(rename(Contact), stored)).toMatchObject({
      status: 'complete',
      declared,
      drift,
    })

    expect(await rename(Contact).plan()).toEqual({ steps: [] })

    expect(await assertReadOnly(db.migrate(), stored)).toMatchObject({
      status: 'complete',
      declared: { differences: [{ property: 'column', kind: 'added' }, removal] },
      drift,
    })

    expect(await assertReadOnly(rename(renamed()), stored)).toMatchObject({
      status: 'incomplete',
      declared: { status: 'unavailable', issues: [{ code: 'invalidRename' }] },
      drift,
    })
  })
}

function registerOwnership({
  client,
  stored,
  exec,
  historyNamespace,
  historyName,
}: ReportFixture) {
  it('should exclude verified storage under complete namespace ownership without granting table drops', async () => {
    const options = {
      migrationHistory: true,
      migrationOwnership: [
        { kind: 'completeNamespace' as const, namespace: historyNamespace },
      ],
    }

    const db = withTracing(client({ ...options, schemas: [] }))
    await db.migrate().policy('sync').execute()
    const migration = db.migrate()
    expect(await assertReadOnly(migration, stored)).toMatchObject({
      status: 'complete',
      declared: unchanged,
      drift: unchanged,
    })

    const Claimed = defineTable(
      historyName,
      { id: string() },
      { primaryKey: 'id', namespace: historyNamespace },
    )

    await expect(
      client({ ...options, schemas: [Claimed] })
        .migrate()
        .report(),
    ).rejects.toThrow(/history storage/i)

    await exec(
      `create table ${historyNamespace[0].spelling}.obsolete (id integer primary key)`,
    )

    const target = { kind: 'relation', relation: { relation: { spelling: 'obsolete' } } }
    expect(await assertReadOnly(migration, stored)).toMatchObject({
      status: 'complete',
      declared: unchanged,
      drift: { differences: [{ target, property: 'relation', kind: 'extra' }] },
    })

    expect(await migration.plan()).toMatchObject({
      steps: [{ kind: 'drop_table', target }],
    })

    await expect(migration.execute()).rejects.toMatchObject({ stage: 'permission' })
  })
}

function registerAdditive({ client, stored, exec }: ReportFixture) {
  it('should ignore permitted additive extras while inspecting all declared columns', async () => {
    const db = withTracing(
      client({
        ...defaults,
        migrationOwnership: [{ kind: 'relation', relation: Accounts, shape: 'additive' }],
      }),
    )

    await db.runMigrations()
    await exec('alter table accounts add column extra text')

    expect(await assertReadOnly(db.migrate(), stored)).toMatchObject({
      status: 'complete',
      declared: unchanged,
      drift: unchanged,
    })

    await exec('alter table accounts drop column email')

    expect(await assertReadOnly(db.migrate(), stored)).toMatchObject({
      status: 'complete',
      declared: unchanged,
      drift: { differences: [missing] },
    })
  })
}

export function runReportContract(fixture: ReportFixture) {
  registerObservation(fixture)
  registerRemoval(fixture)
  registerDefaults(fixture)
  registerRedaction(fixture)
  registerRename(fixture)
  registerOwnership(fixture)
  registerAdditive(fixture)
}
