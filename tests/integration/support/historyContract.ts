import { number, pipe, string } from 'valibot'
import { expect, it } from 'vitest'

import { resolveMigrationBaseline, withHistoryRead } from '@/ddl/migrationHistory'
import { resolveDialect } from '@/dialects'
import type {
  CreateDatabaseConfig,
  Db,
  MigrationBaseline,
  MigrationHistoryRun,
  OperationSessionDisposition,
  OperationSessionProvider,
} from '@/index'
import { column, defineTable, desiredSchemaChecksum } from '@/index'
import type { Executor } from '@/query'

type HistoryFixture = {
  reader: () => OperationSessionProvider
  client: (config: Omit<CreateDatabaseConfig, 'connector'>) => Db
  stored: () => Promise<unknown[]>
  resetTable: () => Promise<void>
  replaceLatest: (request: string, completion: string) => Promise<void>
}

const account = defineTable('accounts', { id: string() }, { primaryKey: 'id' })
const defaults = { schemas: [account], migrationHistory: true }

async function historyRuns(db: Db): Promise<readonly MigrationHistoryRun[]> {
  const result = await db.migrate().history()

  if (result.state !== 'ready') throw new Error('Expected readable migration history')

  return result.runs
}

async function expectUnavailableReport(db: Db, baseline: MigrationBaseline) {
  await expect(db.migrate().report()).resolves.toMatchObject({
    status: 'unavailable',
    baseline,
    declared: null,
    drift: null,
  })
}

function registerPinnedRead({ client, reader }: HistoryFixture) {
  it('should resolve a baseline at the preceding catalog read even across a concurrent commit', async () => {
    const provider = reader()
    const writer = client(defaults)
    await writer.runMigrations()
    const [first] = await historyRuns(writer)
    const { snapshot } = first.request
    const lease = await provider.open()
    const session = {
      dialect: resolveDialect(snapshot.dialect),
      databaseIdentity: lease.identity.database,
    }

    const executor: Executor = {
      execute: (query) => lease.query(query),
      run: (query) => lease.run(query),
    }

    const release: { disposition: OperationSessionDisposition } = { disposition: 'reuse' }
    try {
      const result = await withHistoryRead(
        executor,
        session,
        () => {
          release.disposition = 'discard'
        },
        false,
        async () => {
          await executor.execute({ sql: 'select count(*) from accounts', params: [] })
          await writer.runMigrations()
          return resolveMigrationBaseline(executor, session, snapshot)
        },
      )

      expect(result).toMatchObject({
        state: 'verified',
        baseline: { runId: first.runId },
      })

      expect(await writer.migrate().baseline()).toMatchObject({
        state: 'verified',
        baseline: { ordinal: '2' },
      })
    } finally {
      try {
        await lease.release(release.disposition)
      } finally {
        await provider.close()
      }
    }
  })
}

function registerAdoption({ client }: HistoryFixture) {
  it('should leave storage absent on preview, disabled execution and read-only inspection', async () => {
    const ordinary = client({ schemas: [account] })
    const db = client(defaults)
    expect(await ordinary.migrate().history()).toEqual({ state: 'disabled' })
    await ordinary.runMigrations()
    expect(await db.migrate().plan()).toEqual({ steps: [] })
    expect(await db.migrate().dryRun()).toMatchObject({ actions: [] })
    expect(await db.migrate().baseline()).toEqual({ state: 'missing' })
    expect(await db.migrate().history()).toEqual({ state: 'missing' })

    await db.migrate().policy('expand-only').execute()
    await db.runMigrations()
    const runs = await historyRuns(db)
    expect(runs).toHaveLength(2)
    expect(runs[0].request.policy).toBe('expand-only')
    expect(runs[0].runId).not.toBe(runs[1].runId)

    for (const run of runs) {
      expect(run.completion).toMatchObject({ verified: true, outcome: 'unchanged' })
      expect(run.request.plan.steps).toEqual([])

      expect(run.request.desiredChecksum).toBe(
        desiredSchemaChecksum(run.request.snapshot),
      )
    }

    await db.transaction(async (tx) => {
      expect(await tx.migrate().baseline()).toMatchObject({
        state: 'verified',
        baseline: { runId: runs[1].runId },
      })
    })

    expect(await historyRuns(db)).toEqual(runs)
  })
}

function registerScopes({ client, replaceLatest }: HistoryFixture) {
  it('should never reach past an incompatible newer success or share another application’s history', async () => {
    const db = client(defaults)
    await db.runMigrations()
    const additive = client({
      ...defaults,
      migrationOwnership: [{ kind: 'relation', relation: account, shape: 'additive' }],
    })

    await additive.runMigrations()
    const runs = await historyRuns(db)
    const incompatible = await db.migrate().baseline()
    expect(incompatible).toMatchObject({
      state: 'incompatible',
      reason: 'scope',
      runId: runs[1].runId,
      compatibility: { reasons: ['ownership'] },
    })

    await expectUnavailableReport(db, incompatible)
    const isolated = client({ ...defaults, applicationId: 'isolated' })
    expect(await isolated.migrate().baseline()).toEqual({ state: 'missing' })
    await isolated.runMigrations()
    expect(await historyRuns(isolated)).toHaveLength(1)
    expect(await historyRuns(db)).toHaveLength(2)
    await replaceLatest('invalid', 'invalid')

    expect(await db.migrate().baseline()).toEqual({
      state: 'unavailable',
      reason: 'invalidRecord',
    })

    expect(await db.migrate().history()).toEqual({
      state: 'unavailable',
      reason: 'invalidRecord',
    })

    expect((await isolated.migrate().baseline()).state).toBe('verified')
  })
}

function registerRollbackEvidence({
  client,
  replaceLatest,
  stored,
  resetTable,
}: HistoryFixture) {
  it('should retain the earlier baseline only for a proven rollback', async () => {
    const db = client(defaults)
    await db.runMigrations()
    const [{ runId }] = await historyRuns(db)
    await resetTable()
    await db.runMigrations()
    const { request } = (await stored())[1] as { request: string }

    const invalid = { state: 'unavailable', reason: 'invalidRecord' }
    for (const [outcome, rolledBackActions, expected] of [
      ['rolledBack', [], invalid],
      ['unchanged', [0], invalid],
      ['rolledBack', [0], { state: 'verified', baseline: { runId } }],
    ] as const) {
      const completion = JSON.stringify({
        finishedAt: new Date().toISOString(),
        completedActions: [],
        rolledBackActions,
        verified: false,
        outcome,
        stage: 'ddl',
      })

      await replaceLatest(request, completion)
      expect(await db.migrate().baseline()).toMatchObject(expected)
    }
  })
}

function registerInvalidEvidence({ client, replaceLatest, stored }: HistoryFixture) {
  it('should reject newer formats and contradictory completions without reviving an earlier success', async () => {
    const db = client(defaults)
    await db.runMigrations()
    await db.runMigrations()
    const { request, completion } = (await stored())[1] as {
      request: string
      completion: string
    }

    const wire = JSON.parse(request) as { snapshot: string }

    for (const document of [
      { ...wire, formatVersion: 2 },
      { ...wire, snapshot: JSON.stringify({ formatVersion: 2 }) },
    ]) {
      await replaceLatest(JSON.stringify(document), completion)

      const incompatible = await db.migrate().baseline()
      expect(incompatible).toEqual({
        state: 'incompatible',
        reason: 'format',
      })

      await expectUnavailableReport(db, incompatible)
    }

    await replaceLatest(request, completion.replace('unchanged', 'applied'))

    const invalid = await db.migrate().baseline()
    expect(invalid).toEqual({
      state: 'unavailable',
      reason: 'invalidRecord',
    })

    await expectUnavailableReport(db, invalid)
  })
}

function registerChecksums({ client, resetTable }: HistoryFixture) {
  it('should separate target-only plan checksums from declared table definitions', async () => {
    const db = client(defaults)
    await db.runMigrations()
    await resetTable()
    const changed = defineTable(
      'accounts',
      { id: string(), quantity: number() },
      { primaryKey: 'id' },
    )

    const next = client({ ...defaults, schemas: [changed] })
    expect((await next.migrate().baseline()).state).toBe('verified')
    await next.migrate().policy('expand-only').execute()
    const [first, second] = await historyRuns(next)
    expect(first.request.plan.steps).toMatchObject([{ kind: 'create_table' }])
    expect(first.request.planChecksum).toBe(second.request.planChecksum)
    expect(first.request.desiredChecksum).not.toBe(second.request.desiredChecksum)
    expect(second.request.actions[0].sourceStepIndexes).toEqual([0])
  })
}

function registerRedaction({ client, stored }: HistoryFixture) {
  it('should strip default literals and physical SQL from persisted requests and public reads', async () => {
    const secret = 'private-canary-32872'
    const token = pipe(
      string(),
      column({ databaseDefault: { kind: 'literal', value: secret } }),
    )

    const changed = defineTable('accounts', { id: string(), token }, { primaryKey: 'id' })
    const original = client(defaults)
    await original.runMigrations()
    const db = client({ ...defaults, schemas: [changed] })
    await db.runMigrations()
    const runs = await historyRuns(db)
    const baseline = await db.migrate().baseline()
    expect(baseline).toMatchObject({
      state: 'verified',
      compatibility: { comparison: 'unavailable', reasons: ['redactedDefault'] },
    })

    expect(runs[1].request.plan.steps).toMatchObject([
      { kind: 'add_column', databaseDefault: { kind: 'redacted' } },
    ])

    const observed = JSON.stringify([await stored(), runs, baseline])
    expect(observed).not.toContain(secret)
    expect(observed).not.toMatch(/alter table|create table|params|statements/i)
  })
}

export function runHistoryContract(fixture: HistoryFixture) {
  registerPinnedRead(fixture)
  registerAdoption(fixture)
  registerScopes(fixture)
  registerRollbackEvidence(fixture)
  registerInvalidEvidence(fixture)
  registerChecksums(fixture)
  registerRedaction(fixture)
}
