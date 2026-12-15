import { randomUUID } from 'node:crypto'
import type { QueryResult } from 'pg'
import { Client } from 'pg'
import { boolean, nullable, pipe, string, uuid } from 'valibot'
import { beforeAll, describe, expect, it } from 'vitest'

import { column, defineTable, generateMigrationReview, reference } from '@/index'

import { assertGuardedReview } from '../support/migrationReviewContract'

import { waitForPostgres } from './postgres.setup'
import type { PostgresDatabaseContext, SessionEvent } from './postgresIntegration'
import { quoteIdentifier, withPostgresDatabase } from './postgresIntegration'

const RollbackBefore = defineTable(
  'rollback_records',
  { id: string(), payload: string() },
  { primaryKey: 'id', indexes: [{ name: 'rollback_payload_idx', columns: ['payload'] }] },
)

const RollbackAfter = defineTable(
  'rollback_records',
  {
    id: string(),
    payload: string(),
    addedOne: pipe(
      string(),
      column({ databaseDefault: { kind: 'literal', value: 'one' } }),
    ),
    addedTwo: pipe(
      string(),
      column({ databaseDefault: { kind: 'literal', value: 'two' } }),
    ),
  },
  { primaryKey: 'id', indexes: [{ name: 'rollback_payload_idx', columns: ['payload'] }] },
)

const ManagedBaseline = defineTable(
  'managed_records',
  { id: string(), payload: string(), legacy: string() },
  {
    primaryKey: 'id',
    indexes: [{ name: 'managed_legacy_idx', columns: ['legacy'] }],
  },
)

const ManagedConstructive = defineTable(
  'managed_records',
  {
    id: string(),
    payload: string(),
    legacy: string(),
    added: pipe(
      string(),
      column({ databaseDefault: { kind: 'literal', value: 'added' } }),
    ),
  },
  {
    primaryKey: 'id',
    indexes: [
      { name: 'managed_legacy_idx', columns: ['legacy'] },
      { name: 'managed_added_idx', columns: ['added'] },
    ],
  },
)

const NotNullIndexed = defineTable(
  'not_null_records',
  { id: string(), indexedValue: string() },
  {
    primaryKey: 'id',
    indexes: [{ name: 'not_null_records_indexed_idx', columns: ['indexedValue'] }],
  },
)

const NotNullWithoutIndex = defineTable(
  'not_null_records',
  { id: string(), indexedValue: string() },
  { primaryKey: 'id' },
)

beforeAll(waitForPostgres)

it('should reconcile registered tables through runMigrations and keep the client usable', async () => {
  await withPostgresDatabase([RollbackBefore], async ({ db }) => {
    await db.runMigrations({ lockTimeoutMs: 5_000 })
    await db.insert(RollbackBefore).values({ id: 'one', payload: 'retained' }).execute()
    await db.runMigrations()

    expect(await db.migrate().plan()).toEqual({ steps: [] })

    expect(await db.from(RollbackBefore).execute()).toEqual([
      { id: 'one', payload: 'retained' },
    ])
  })
})

/** Confirms fresh inferred columns and their foreign key exist in the native catalog. */
async function assertInferredUuidCatalog(admin: Client, schema: string) {
  const types = await admin.query<{
    table_name: string
    column_name: string
    data_type: string
  }>(
    `select table_name, column_name, data_type from information_schema.columns
     where table_schema = $1 and table_name in ('inferred_uuid_parent', 'inferred_uuid_child')
     order by table_name, ordinal_position`,
    [schema],
  )

  expect(types.rows).toEqual([
    { table_name: 'inferred_uuid_child', column_name: 'id', data_type: 'uuid' },
    { table_name: 'inferred_uuid_child', column_name: 'parentId', data_type: 'uuid' },
    { table_name: 'inferred_uuid_parent', column_name: 'id', data_type: 'uuid' },
    { table_name: 'inferred_uuid_parent', column_name: 'optionalId', data_type: 'uuid' },
  ])

  const foreignKeys = await admin.query<{ count: string }>(
    `select count(*)::text as count from pg_constraint con
     join pg_class tbl on tbl.oid = con.conrelid
     join pg_namespace ns on ns.oid = tbl.relnamespace
     where ns.nspname = $1 and tbl.relname = 'inferred_uuid_child' and con.contype = 'f'`,
    [schema],
  )

  expect(foreignKeys.rows).toEqual([{ count: '1' }])
}

describe('PostgreSQL inferred UUID migration', () => {
  it('should migrate inferred UUID keys and references, map supplied strings, and converge', async () => {
    const Parent = defineTable(
      'inferred_uuid_parent',
      { id: pipe(string(), uuid()), optionalId: nullable(pipe(string(), uuid())) },
      { primaryKey: 'id' },
    )

    const Child = defineTable(
      'inferred_uuid_child',
      { id: pipe(string(), uuid()), parentId: reference(Parent, 'id') },
      { primaryKey: 'id' },
    )

    await withPostgresDatabase([Child, Parent], async ({ db, admin, schema }) => {
      await db.migrate().execute()
      await assertInferredUuidCatalog(admin, schema)

      const uppercase = '550E8400-E29B-41D4-A716-446655440000'
      const canonical = uppercase.toLowerCase()
      const childId = '660e8400-e29b-41d4-a716-446655440000'
      await db.insert(Parent).values({ id: uppercase, optionalId: null }).execute()
      await db.insert(Child).values({ id: childId, parentId: uppercase }).execute()

      expect(await db.from(Parent).execute()).toEqual([
        { id: canonical, optionalId: null },
      ])

      expect(await db.from(Child).execute()).toEqual([
        { id: childId, parentId: canonical },
      ])

      await expect(db.migrate().plan()).resolves.toEqual({ steps: [] })
    })
  })
})

const GuardedBefore = defineTable(
  'guarded_drop',
  { id: string(), removed: nullable(string()) },
  { primaryKey: 'id' },
)

const GuardedAfter = defineTable('guarded_drop', { id: string() }, { primaryKey: 'id' })

const MixedBefore = defineTable(
  'mixed_guarded_drop',
  { id: string(), safe: nullable(string()), unsafe: nullable(string()) },
  { primaryKey: 'id' },
)

const MixedAfter = defineTable(
  'mixed_guarded_drop',
  {
    id: string(),
    added: pipe(
      string(),
      column({ databaseDefault: { kind: 'literal', value: 'added' } }),
    ),
  },
  { primaryKey: 'id' },
)

const QuotedGuardBefore = defineTable(
  'odd"guard',
  { id: string(), removed: nullable(pipe(boolean(), column({ name: 'odd"column' }))) },
  { primaryKey: 'id' },
)

const QuotedGuardAfter = defineTable('odd"guard', { id: string() }, { primaryKey: 'id' })

describe('PostgreSQL guarded NULL-only column drops', () => {
  it('should drop a column containing only NULL values', async () => {
    await withPostgresDatabase(
      [GuardedBefore],
      async ({ db, admin, schema, createDatabase }) => {
        await db.migrate().execute()

        await admin.query(
          `insert into ${quoteIdentifier(schema)}."guarded_drop" (id, removed) values ($1, NULL)`,
          ['row'],
        )

        const destructive = createDatabase([GuardedAfter], {
          migrationOwnership: [
            { kind: 'relation', relation: GuardedAfter, shape: 'complete' },
          ],
        })

        expect(
          (await destructive.migrate().dryRun()).preconditions.map(
            (condition) => condition.kind,
          ),
        ).toContain('column_has_only_nulls')

        await destructive.migrate().execute()
        await expect(destructive.migrate().plan()).resolves.toEqual({ steps: [] })
      },
    )
  })

  it('should drop the guarded column of an empty table', async () => {
    await withPostgresDatabase([GuardedBefore], async ({ db, createDatabase }) => {
      await db.migrate().execute()
      const destructive = createDatabase([GuardedAfter], {
        migrationOwnership: [
          { kind: 'relation', relation: GuardedAfter, shape: 'complete' },
        ],
      })

      await destructive.migrate().execute()
      expect(await destructive.migrate().plan()).toEqual({ steps: [] })
    })
  })
})

it('should guard a quoted physical column containing false', async () => {
  await withPostgresDatabase(
    [QuotedGuardBefore],
    async ({ db, admin, schema, createDatabase }) => {
      await db.migrate().execute()
      const table = `${quoteIdentifier(schema)}."odd""guard"`
      await admin.query(`insert into ${table} (id,"odd""column") values ($1,false)`, [
        'row',
      ])

      const destructive = createDatabase([QuotedGuardAfter], {
        migrationOwnership: [
          { kind: 'relation', relation: QuotedGuardAfter, shape: 'complete' },
        ],
      })

      const error = await destructive
        .migrate()
        .execute()
        .catch((cause: unknown) => cause)

      expect(error).toMatchObject({
        stage: 'precondition',
        preconditionFailure: {
          target: {
            relation: { relation: { spelling: 'odd"guard' } },
            column: { spelling: 'odd"column' },
          },
          reason: 'contains_non_null_values',
        },
      })

      expect((await admin.query(`select "odd""column" from ${table}`)).rows).toEqual([
        { 'odd"column': false },
      ])
    },
  )
})

it('should keep the live guard after reviewing a removal in another environment', async () => {
  await withPostgresDatabase([GuardedBefore], async ({ db, createDatabase }) => {
    await db.migrate().execute()
    const row = { id: 'row', removed: 'retained' }
    await db.insert(GuardedBefore).values(row).execute()

    await assertGuardedReview(
      generateMigrationReview,
      GuardedBefore,
      {
        dialect: 'postgresql',
        schemas: [GuardedAfter],
        namespaceContext: {
          writableDefault: [
            { role: 'database', spelling: 'development' },
            { role: 'schema', spelling: 'app' },
          ],
        },
      },
      createDatabase([GuardedAfter]).migrate(),
    )

    expect(await db.from(GuardedBefore).execute()).toEqual([row])
  })
})

describe('PostgreSQL populated column drops', () => {
  it('should block an empty string before DDL and permit the explicit override', async () => {
    await withPostgresDatabase(
      [GuardedBefore],
      async ({ db, admin, schema, createDatabase }) => {
        await db.migrate().execute()

        await admin.query(
          `insert into ${quoteIdentifier(schema)}."guarded_drop" (id, removed) values ($1, $2)`,
          ['row', ''],
        )

        const destructive = createDatabase([GuardedAfter], {
          migrationOwnership: [
            { kind: 'relation', relation: GuardedAfter, shape: 'complete' },
          ],
        })

        await expect(destructive.migrate().execute()).rejects.toMatchObject({
          stage: 'precondition',
          preconditionFailure: { reason: 'contains_non_null_values' },
        })

        expect(
          (
            await admin.query(
              `select removed from ${quoteIdentifier(schema)}."guarded_drop"`,
            )
          ).rows,
        ).toEqual([{ removed: '' }])

        await destructive.migrate().allow('dangerouslyDropColumn').execute()
        await expect(destructive.migrate().plan()).resolves.toEqual({ steps: [] })
      },
    )
  })
})

async function mixedTableSnapshot(admin: Client, schema: string) {
  const table = `${quoteIdentifier(schema)}."mixed_guarded_drop"`
  return {
    columns: (
      await admin.query(
        'select column_name from information_schema.columns where table_schema=$1 and table_name=$2 order by ordinal_position',
        [schema, 'mixed_guarded_drop'],
      )
    ).rows,
    values: (await admin.query(`select * from ${table}`)).rows,
  }
}

it('should reject a whole mixed plan before any PostgreSQL DDL', async () => {
  await withPostgresDatabase(
    [MixedBefore],
    async ({ db, admin, schema, createDatabase }) => {
      await db.migrate().execute()
      const table = `${quoteIdentifier(schema)}."mixed_guarded_drop"`
      await admin.query(`insert into ${table} (id,safe,unsafe) values ($1,NULL,$2)`, [
        'row',
        'kept',
      ])

      const statements: string[] = []
      const destructive = createDatabase([MixedAfter], {
        migrationOwnership: [
          { kind: 'relation', relation: MixedAfter, shape: 'complete' },
        ],
        hooks: {
          before: ({ sql }) => {
            if (/^(?:create|alter|drop)\s/i.test(sql)) statements.push(sql)
          },
        },
      })

      const before = await mixedTableSnapshot(admin, schema)
      const error = await destructive
        .migrate()
        .execute()
        .catch((cause: unknown) => cause)

      expect(error).toMatchObject({
        stage: 'precondition',
        outcome: 'unchanged',
        preconditionFailure: { reason: 'contains_non_null_values' },
      })

      expect(statements).toEqual([])

      expect(await mixedTableSnapshot(admin, schema)).toEqual(before)
    },
  )
})

/** Waits until the migration requests a relation lock blocked by the writer. */
async function waitForBlockedRelationLock(admin: Client, table: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const result = await admin.query<{ waiting: boolean }>(
          `select exists (
            select 1 from pg_locks
            where locktype = 'relation' and relation = $1::regclass
              and mode = 'AccessExclusiveLock' and not granted
              and pg_backend_pid() = any(pg_blocking_pids(pid))
          ) as waiting`,
          [table],
        )

        return result.rows[0].waiting
      },
      { timeout: 5_000 },
    )
    .toBe(true)
}

function registerWaitingWriterCase() {
  it('should see a writer commit made while the relation lock waits', async () => {
    await withPostgresDatabase(
      [GuardedBefore],
      async ({ db, admin, schema, createDatabase }) => {
        await db.migrate().execute()
        const table = `${quoteIdentifier(schema)}."guarded_drop"`

        await admin.query(`insert into ${table} (id, removed) values ($1, NULL)`, ['row'])

        const destructive = createDatabase([GuardedAfter], {
          migrationOwnership: [
            { kind: 'relation', relation: GuardedAfter, shape: 'complete' },
          ],
        })

        await admin.query('begin')

        let migration: Promise<unknown> | undefined

        try {
          await admin.query(`update ${table} set removed = $1 where id = $2`, [
            'committed while waiting',
            'row',
          ])

          migration = destructive
            .migrate()
            .execute()
            .catch((cause: unknown) => cause)

          await waitForBlockedRelationLock(admin, table)
          await admin.query('commit')

          expect(await migration).toMatchObject({
            stage: 'precondition',
            preconditionFailure: { reason: 'contains_non_null_values' },
          })

          expect((await admin.query(`select removed from ${table}`)).rows).toEqual([
            { removed: 'committed while waiting' },
          ])
        } finally {
          await admin.query('rollback')
          await migration
        }
      },
    )
  })
}

function createPostgresLockGate(
  createDatabase: PostgresDatabaseContext<[typeof GuardedBefore]>['createDatabase'],
) {
  let locked!: () => void
  const afterLock = new Promise<void>((resolve) => {
    locked = resolve
  })

  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })

  const destructive = createDatabase([GuardedAfter], {
    migrationOwnership: [{ kind: 'relation', relation: GuardedAfter, shape: 'complete' }],
    hooks: {
      after: async ({ sql }) => {
        if (/^lock table /i.test(sql)) {
          locked()
          await gate
        }
      },
    },
  })

  return { destructive, afterLock, release }
}

async function observeBlockedWrite(
  writer: Client,
  admin: Client,
  table: string,
  afterLock: Promise<void>,
  migration: Promise<void>,
  onWrite: (write: Promise<unknown>) => void,
) {
  const pid = (await writer.query<{ pid: number }>('select pg_backend_pid() as pid'))
    .rows[0].pid

  await Promise.race([
    afterLock,
    migration.then(
      () => {
        throw new Error('migration completed before relation-lock hook')
      },
      (cause: unknown) => {
        throw cause
      },
    ),
  ])

  const write = writer
    .query(`update ${table} set removed=$1 where id=$2`, ['too late', 'row'])
    .then(
      (result) => result,
      (error: unknown) => error,
    )

  onWrite(write)

  let blockers: number[] = []
  for (let attempt = 0; attempt < 100 && blockers.length === 0; attempt++) {
    blockers = (
      await admin.query<{ blockers: number[] }>(
        'select pg_blocking_pids($1) as blockers',
        [pid],
      )
    ).rows[0].blockers
  }

  expect(blockers.length).toBeGreaterThan(0)
}

function registerBlockedWriterCase() {
  it('should block a writer after the relation lock is acquired and through the guard', async () => {
    await withPostgresDatabase(
      [GuardedBefore],
      async ({ db, admin, schema, createDatabase }) => {
        await db.migrate().execute()
        const table = `${quoteIdentifier(schema)}."guarded_drop"`
        await admin.query(`insert into ${table} (id,removed) values ($1,NULL)`, ['row'])
        const { destructive, afterLock, release } = createPostgresLockGate(createDatabase)

        const connectionString = process.env.POSTGRESQL_URL

        if (!connectionString) throw new Error('PostgreSQL integration URL missing')

        const writer = new Client({ connectionString })
        await writer.connect()
        let migration: Promise<void> | undefined
        let write: Promise<unknown> | undefined
        let migrationFailure: unknown
        let writerResult: unknown
        try {
          migration = destructive.migrate().execute()

          await observeBlockedWrite(
            writer,
            admin,
            table,
            afterLock,
            migration,
            (pending) => {
              write = pending
            },
          )
        } finally {
          release()

          if (migration)
            migrationFailure = await migration.catch((cause: unknown) => cause)

          if (write) writerResult = await write

          await writer.end()
        }

        expect(migrationFailure).toBeUndefined()
        expect(writerResult).toMatchObject({ code: '42703' })
        expect(await destructive.migrate().plan()).toEqual({ steps: [] })

        expect((await admin.query(`select id from ${table}`)).rows).toEqual([
          { id: 'row' },
        ])
      },
    )
  })
}

describe('PostgreSQL guarded column-drop locking', () => {
  registerWaitingWriterCase()
  registerBlockedWriterCase()

  it('should report a NOWAIT relation conflict as retryable without changing the schema', async () => {
    await withPostgresDatabase(
      [GuardedBefore],
      async ({ db, admin, schema, createDatabase }) => {
        await db.migrate().execute()
        const table = `${quoteIdentifier(schema)}."guarded_drop"`
        const destructive = createDatabase([GuardedAfter], {
          applicationId: schema,
          migrationOwnership: [
            { kind: 'relation', relation: GuardedAfter, shape: 'complete' },
          ],
        })

        await admin.query('begin')

        try {
          await admin.query(`lock table ${table} in row exclusive mode`)

          await expect(
            destructive.migrate().execute({ lockTimeoutMs: 0 }),
          ).rejects.toMatchObject({
            stage: 'lock',
            outcome: 'unchanged',
            retryable: true,
            cause: { _tag: 'DriverError', code: '55P03' },
          })

          await admin.query(`select removed from ${table}`)
        } finally {
          await admin.query('rollback')
        }

        await destructive.migrate().execute({ lockTimeoutMs: 0 })
        expect(await destructive.migrate().plan()).toEqual({ steps: [] })
      },
    )
  })
})

describe('PostgreSQL migration runtime integration', () => {
  it('should drop an ordinary index from a PostgreSQL 18 table with NOT NULL constraints', async ({
    skip,
  }) => {
    await withPostgresDatabase(
      [NotNullIndexed],
      async ({ db, schema, admin, createDatabase }) => {
        const version = await admin.query<{ server_version_num: string }>(
          "select current_setting('server_version_num') as server_version_num",
        )

        if (Number(version.rows[0].server_version_num) < 180000) {
          skip()
          return
        }

        await db.migrate().execute()
        const nullConstraints = await admin.query<{ count: string }>(
          `select count(*)::text as count from pg_constraint con
           join pg_class tbl on tbl.oid = con.conrelid
           join pg_namespace n on n.oid = tbl.relnamespace
           where n.nspname = $1 and tbl.relname = 'not_null_records' and con.contype = 'n'`,
          [schema],
        )

        expect(Number(nullConstraints.rows[0].count)).toBeGreaterThan(0)

        const destructive = createDatabase([NotNullWithoutIndex], {
          migrationOwnership: [
            { kind: 'relation', relation: NotNullWithoutIndex, shape: 'complete' },
          ],
        })

        const plan = await destructive.migrate().plan()
        expect(plan.steps.map((step) => step.kind)).toEqual(['drop_index'])
        await destructive.migrate().allow('dropIndex').execute()
        await expect(destructive.migrate().plan()).resolves.toEqual({ steps: [] })
      },
    )
  })
})

/**
 * Checks preserved row values after constructive migration and confirms the
 * declared-absent relation was removed.
 *
 * @param admin - Administrative PostgreSQL client that owns isolated namespace setup and
 *   cleanup.
 * @param schema - Isolated or resolved SQL schema spelling used for physical relation
 *   access.
 */
async function assertConstructiveRowsAndOrphanRemoval(admin: Client, schema: string) {
  const preserved = await admin.query<{
    id: string
    payload: string
    legacy: string
    added: string
  }>(
    `select id, payload, legacy, added
           from ${quoteIdentifier(schema)}.${quoteIdentifier('managed_records')}`,
  )

  expect(preserved.rows).toEqual([
    { id: 'kept', payload: 'payload', legacy: 'legacy', added: 'added' },
  ])

  const removed = await admin.query<{ relation: string | null }>(
    'select to_regclass($1)::text as relation',
    [`${schema}.managed_orphan`],
  )

  expect(removed.rows).toEqual([{ relation: null }])
}

/**
 * Retries the permitted migration and checks data retention and second-plan convergence.
 *
 * @param createDatabase - Factory for an additional database client in the test
 *   namespace.
 * @param admin - Administrative PostgreSQL client that owns isolated namespace setup and
 *   cleanup.
 * @param schema - Isolated or resolved SQL schema spelling used for physical relation
 *   access.
 * @param rowId - Native row identifier supplied by the schema fixture.
 */
async function assertMigrationRetry(
  createDatabase: PostgresDatabaseContext<readonly []>['createDatabase'],
  admin: Client,
  schema: string,
  rowId: string,
) {
  const retry = createDatabase([RollbackAfter])
  await retry.migrate().execute()
  await expect(retry.migrate().plan()).resolves.toEqual({ steps: [] })

  const afterRetry = await admin.query<{
    id: string
    payload: string
    addedOne: string
    addedTwo: string
  }>(
    `select id, payload, "addedOne", "addedTwo"
         from ${quoteIdentifier(schema)}.${quoteIdentifier('rollback_records')}`,
  )

  expect(afterRetry.rows).toEqual([
    { id: rowId, payload: 'retained', addedOne: 'one', addedTwo: 'two' },
  ])
}

/**
 * Executes an explicitly permitted absent-relation plan and checks second-plan
 * convergence.
 *
 * @param createDatabase - Factory for an additional database client in the test
 *   namespace.
 * @param schema - Isolated or resolved SQL schema spelling used for physical relation
 *   access.
 */
async function assertAbsentRelationMigration(
  createDatabase: PostgresDatabaseContext<readonly []>['createDatabase'],
  schema: string,
) {
  const destructive = createDatabase([] as const, {
    migrationOwnership: [
      {
        kind: 'absentRelation',
        relation: {
          namespace: [{ role: 'schema', spelling: schema }],
          relation: 'managed_orphan',
        },
      },
    ],
  })

  const destructivePlan = await destructive.migrate().plan()
  expect(destructivePlan.steps.map((step) => step.kind)).toEqual(['drop_table'])
  await destructive.migrate().allow('dropTable').execute()
  await expect(destructive.migrate().plan()).resolves.toEqual({ steps: [] })
}

/**
 * Creates a client whose selected DDL statement fails inside the real migration
 * transaction.
 *
 * @param createDatabase - Factory for an additional database client in the test
 *   namespace.
 *
 * @returns A client whose selected DDL statement fails inside the real migration
 *   transaction.
 */
function createFailingMigrationDatabase(
  createDatabase: PostgresDatabaseContext<readonly []>['createDatabase'],
) {
  let ddlCount = 0
  const statements: SessionEvent[] = []
  const failing = createDatabase([RollbackAfter], {
    hooks: {
      /** Observes a physical SQL call before native execution. */
      before(event) {
        if (!/^(?:create|alter|drop)\s/i.test(event.sql)) return

        statements.push(event)
        ddlCount++

        if (ddlCount === 2) throw new Error('injected second DDL failure')
      },
    },
  })

  return { failing, statements }
}

/**
 * Checks original columns, indexes, and row data after migration transaction rollback.
 *
 * @param admin - Administrative PostgreSQL client that owns isolated namespace setup and
 *   cleanup.
 * @param schema - Isolated or resolved SQL schema spelling used for physical relation
 *   access.
 * @param indexesBefore - Observed index definitions captured before the migration.
 * @param rowId - Native row identifier supplied by the schema fixture.
 */
async function assertRollbackPreservesCatalogAndRows(
  admin: Client,
  schema: string,
  indexesBefore: QueryResult<{ indexdef: string; indexname: string }>,
  rowId: string,
) {
  const columnsAfterFailure = await admin.query<{ column_name: string }>(
    `select column_name from information_schema.columns
         where table_schema = $1 and table_name = 'rollback_records'
         order by ordinal_position`,
    [schema],
  )

  expect(columnsAfterFailure.rows.map(({ column_name }) => column_name)).toEqual([
    'id',
    'payload',
  ])

  const indexesAfterFailure = await admin.query<{
    indexdef: string
    indexname: string
  }>(
    `select indexname, indexdef from pg_indexes
           where schemaname = $1 and tablename = 'rollback_records'
           order by indexname`,
    [schema],
  )

  expect(indexesAfterFailure.rows).toEqual(indexesBefore.rows)

  expect(indexesAfterFailure.rows.map(({ indexname }) => indexname)).toContain(
    'rollback_payload_idx',
  )

  const original = await admin.query<{ id: string; payload: string }>(
    `select id, payload from ${quoteIdentifier(schema)}.${quoteIdentifier('rollback_records')}`,
  )

  expect(original.rows).toEqual([{ id: rowId, payload: 'retained' }])
}

describe('PostgreSQL migration runtime integration: rolls back a partial DDL attempt and converges on retry without data loss', () => {
  it('should roll back a partial DDL attempt and converge on retry without data loss', async () => {
    await withPostgresDatabase(
      [RollbackBefore],
      async ({ db, schema, admin, createDatabase }) => {
        const rowId = randomUUID()
        await db.migrate().execute()

        await db
          .insert(RollbackBefore)
          .values({ id: rowId, payload: 'retained' })
          .execute()

        const indexesBefore = await admin.query<{
          indexdef: string
          indexname: string
        }>(
          `select indexname, indexdef from pg_indexes
           where schemaname = $1 and tablename = 'rollback_records'
           order by indexname`,
          [schema],
        )

        const { failing, statements } = createFailingMigrationDatabase(createDatabase)

        const plan = await failing.migrate().plan()
        expect(plan.steps.filter((step) => step.kind === 'add_column')).toHaveLength(2)

        await expect(failing.migrate().execute()).rejects.toMatchObject({
          _tag: 'MigrationError',
          stage: 'ddl',
          outcome: 'rolledBack',
        })

        expect(statements).toHaveLength(2)
        await assertRollbackPreservesCatalogAndRows(admin, schema, indexesBefore, rowId)

        await assertMigrationRetry(createDatabase, admin, schema, rowId)
      },
    )
  })
})

describe('PostgreSQL constructive migration integration', () => {
  it('should execute constructive and an explicitly permitted absent-relation plan', async () => {
    await withPostgresDatabase(
      [ManagedBaseline],
      async ({ db, schema, admin, createDatabase }) => {
        await db.migrate().execute()

        await admin.query(
          `create table ${quoteIdentifier(schema)}.${quoteIdentifier('managed_orphan')} (value text)`,
        )

        await db
          .insert(ManagedBaseline)
          .values({ id: 'kept', payload: 'payload', legacy: 'legacy' })
          .execute()

        const constructive = createDatabase([ManagedConstructive], {
          migrationOwnership: [
            { kind: 'relation', relation: ManagedConstructive, shape: 'additive' },
          ],
        })

        const plan = await constructive.migrate().plan()
        expect(plan.steps.map((step) => step.kind)).toEqual([
          'add_column',
          'create_index',
        ])

        await constructive.migrate().execute()
        await expect(constructive.migrate().plan()).resolves.toEqual({ steps: [] })

        await assertAbsentRelationMigration(createDatabase, schema)

        await assertConstructiveRowsAndOrphanRemoval(admin, schema)
      },
    )
  })
})
