import type { Connector } from 'db0'
import {
  exactOptional,
  nonNullable,
  nonNullish,
  nonOptional,
  nullable,
  nullish,
  optional,
  pipe,
  string,
  undefinedable,
} from 'valibot'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import type { MigrateBuilder } from '@/ddl/migrate'
import { createMigrateBuilder } from '@/ddl/migrate'
import { POSTGRES_IDENTITY_POLICY } from '@/dialects/postgres/identity'
import { POSTGRES_PHYSICAL_NAMING } from '@/dialects/postgres/naming'
import type { MigrationIndexTarget, OperationSessionProvider } from '@/index'
import {
  DriverError,
  MigrationError,
  QueryError,
  SchemaError,
  column,
  createDatabase,
  defineTable,
  postgresDialect,
  reference,
} from '@/index'
import { createCanonicalRelationIdentityModule } from '@/migrations/canonicalRelationIdentity'
import { generatedIndexName } from '@/migrations/physicalNaming'
import { getOperationReleaseCleanupFailures } from '@/operations/coordinator'

import type { PostgresCatalogTableFixture } from './dialects/postgresCatalogFixtures'
import { completePostgresCatalog } from './dialects/postgresCatalogFixtures'
import {
  createMockPostgresConnector,
  createMockStatement,
} from './dialects/postgresNativeClientFixtures'
import {
  columnTarget,
  identifier,
  namespaceTarget,
  relationTarget,
} from './helpers/planTargets'

afterEach(() => {
  vi.restoreAllMocks()
})

const namespaceContext = {
  writableDefault: [
    { role: 'database' as const, spelling: 'test' },
    { role: 'schema' as const, spelling: 'public' },
  ],
}

type MigrationObservations = {
  tables?: PostgresCatalogTableFixture[]
  nameReservations?: { schema: string; name: string }[]
  nullCount?: number
  writes?: readonly string[]
  after?: PostgresCatalogTableFixture[]
  failure?: Error
}

/** Only coordination and guard reads reach the connector before an authorized write. */
function migrationStatement(sql: string, nullCount: number | undefined) {
  if (sql.includes('pg_advisory_unlock')) return createMockStatement([{ unlocked: true }])
  if (sql.includes('pg_try_advisory_lock')) return createMockStatement([{ locked: true }])
  if (sql === 'show lock_timeout') return createMockStatement([{ lock_timeout: '0' }])

  if (sql.includes('count(*)') && sql.includes(' is null') && nullCount !== undefined)
    return createMockStatement([{ count: nullCount }])

  if (/^(begin|commit|rollback|set local|lock table)\b/i.test(sql))
    return createMockStatement()

  throw new Error(`Unexpected PostgreSQL statement: ${sql}`)
}

/**
 * Leave planning, permissions and runtime coordination intact. Each case supplies
 * independent observations and opts into the writes it expects in execution order.
 */
function createMockConnector(options: MigrationObservations = {}) {
  const events: string[] = []
  const writes = options.writes ?? []
  let acknowledged = 0

  vi.spyOn(postgresDialect.catalog, 'introspectCatalog').mockImplementation(
    async (_executor, request) => {
      events.push('catalog')
      const tables =
        acknowledged === writes.length && options.after
          ? options.after
          : (options.tables ?? [])

      return completePostgresCatalog(
        {
          namespaceContext,
          tables,
          nameReservations: options.nameReservations ?? [],
          constraintNameReservations: [],
        },
        request,
      )
    },
  )

  const connector = createMockPostgresConnector({
    onPrepare(sql) {
      events.push(sql)
      const expected = writes.at(acknowledged)

      const matches = expected?.startsWith('create table ')
        ? sql.startsWith(`${expected} (`)
        : sql === expected

      if (!matches) return migrationStatement(sql, options.nullCount)

      return {
        ...createMockStatement(),
        async run() {
          if (options.failure) throw options.failure

          acknowledged++
          return { success: true }
        },
      }
    },
  })

  return Object.assign(connector, { events })
}

const Users = defineTable(
  'users',
  {
    id: pipe(string(), column({ physicalType: { postgresql: 'uuid' } })),
    email: pipe(string(), column({ physicalType: { postgresql: 'text' } })),
  },
  { primaryKey: 'id', namespace: [{ role: 'schema', spelling: 'public' }] },
)

const WrapperMigration = defineTable(
  'wrapper_migration',
  {
    id: pipe(string(), column({ physicalType: { postgresql: 'text' } })),
    exact: exactOptional(
      pipe(
        string(),
        column({
          physicalType: { postgresql: 'varchar(20)' },
          databaseDefault: { kind: 'literal', value: 'default' },
        }),
      ),
    ),
    undefinedValue: undefinedable(
      pipe(string(), column({ physicalType: { postgresql: 'text' } })),
    ),
    nullableValue: nullable(
      pipe(string(), column({ physicalType: { postgresql: 'text' } })),
    ),
    nullishValue: nullish(
      pipe(string(), column({ physicalType: { postgresql: 'text' } })),
    ),
    nonOptionalValue: nonOptional(
      optional(pipe(string(), column({ physicalType: { postgresql: 'text' } }))),
    ),
    nonNullableValue: nonNullable(
      optional(
        nullable(pipe(string(), column({ physicalType: { postgresql: 'text' } }))),
      ),
    ),
    nonNullishValue: nonNullish(
      nullish(pipe(string(), column({ physicalType: { postgresql: 'text' } }))),
    ),
  },
  { primaryKey: 'id', namespace: [{ role: 'schema', spelling: 'public' }] },
)

const AppUsers = defineTable(
  'users',
  { id: pipe(string(), column({ physicalType: { postgresql: 'uuid' } })) },
  { primaryKey: 'id', namespace: [{ role: 'schema', spelling: 'app' }] },
)

const AppPosts = defineTable(
  'posts',
  {
    id: pipe(string(), column({ physicalType: { postgresql: 'uuid' } })),
    authorId: reference(AppUsers, 'id', { onDelete: 'cascade' }),
  },
  { primaryKey: 'id', namespace: [{ role: 'schema', spelling: 'app' }] },
)

const Memberships = defineTable(
  'memberships',
  {
    orgId: pipe(string(), column({ physicalType: { postgresql: 'uuid' } })),
    userId: pipe(string(), column({ physicalType: { postgresql: 'uuid' } })),
  },
  {
    primaryKey: ['orgId', 'userId'],
    namespace: [{ role: 'schema', spelling: 'app' }],
  },
)

/** Builds observed users-table facts matching the desired schema, with optional overrides. */
function matchingUsers(
  extra?: Partial<PostgresCatalogTableFixture>,
): PostgresCatalogTableFixture {
  return {
    schema: 'public',
    name: 'users',
    columns: [
      { name: 'id', dataType: 'uuid', isNullable: false },
      { name: 'email', dataType: 'text', isNullable: false },
    ],
    primaryKey: { name: 'users_pkey', columns: ['id'] },
    uniqueConstraints: [],
    foreignKeys: [],
    indexes: [],
    ...extra,
  }
}

/** Builds destructive catalog evidence for schema reconciliation checks. */
const destructiveCatalog = (): PostgresCatalogTableFixture[] => [
  matchingUsers({
    columns: [
      { name: 'id', dataType: 'uuid', isNullable: false },
      { name: 'email', dataType: 'text', isNullable: false },
      { name: 'legacy', dataType: 'text', isNullable: true },
    ],
    indexes: [{ name: 'users_legacy_idx', columns: ['legacy'], unique: false }],
  }),
  {
    schema: 'public',
    name: 'orphan',
    primaryKey: null,
    columns: [{ name: 'id', dataType: 'uuid', isNullable: false }],
  },
]

const createUsers = {
  writes: ['create table "public"."users"'],
  after: [matchingUsers()],
}

const dropLegacy = {
  writes: [
    'drop index "public"."users_legacy_idx"',
    'alter table "public"."users" drop column "legacy"',
  ],
  after: [matchingUsers()],
}

async function previewSql(migration: MigrateBuilder) {
  const preview = await migration.dryRun()
  return preview.actions.flatMap(({ statements }) => statements.map(({ sql }) => sql))
}

describe('db.migrate() adapters and execution', () => {
  it('should return a stable PostgreSQL SQL preview without running DDL', async () => {
    const connector = createMockConnector()
    const db = createDatabase({ connector, schemas: [Users] })

    const preview = await db.migrate().dryRun()

    expect(preview).toMatchObject({
      atomicity: 'plan-atomic',
      actions: [
        {
          sourceStepIndexes: [0],
          transaction: 'required',
          statements: [
            {
              sql: 'create table "public"."users" ("id" uuid not null, "email" text not null, constraint "users_id__c2b82cf39bf9f504_pkey" primary key ("id"))',
              params: [],
            },
          ],
        },
      ],
    })

    expect(connector.prepared).toEqual([])

    await db.close()
  })
})

describe('db.migrate() PostgreSQL lowering', () => {
  it('should preserve wrapper nullability and inferred types in SQL preview', async () => {
    const connector = createMockConnector()
    const db = createDatabase({ connector, schemas: [WrapperMigration] })

    const plan = await db.migrate().plan()
    expect(plan.steps.some((step) => step.kind === 'create_table')).toBe(true)
    expect(connector.prepared).toEqual([])

    const statements = await previewSql(db.migrate())
    const createSql = statements.find((sql) =>
      /create table .*wrapper_migration/i.test(sql),
    )

    expect(createSql).toBeDefined()
    expect(createSql).toContain('"exact" varchar(20) not null default')
    expect(createSql).toContain('"undefinedValue" text not null')
    expect(createSql).toContain('"nullableValue" text')
    expect(createSql).not.toMatch(/"nullableValue" text not null/i)
    expect(createSql).toContain('"nullishValue" text')
    expect(createSql).not.toMatch(/"nullishValue" text not null/i)
    expect(createSql).toContain('"nonNullableValue" text not null')
    expect(createSql).toContain('"nonOptionalValue" text not null')
    expect(createSql).toContain('"nonNullishValue" text not null')

    expect(connector.prepared).toEqual([])
    await db.close()
  })
})

describe('db.migrate() adapters and execution: lowers the desired schema once per migration operation', () => {
  it('should lower the desired schema once per migration operation', async () => {
    const connector = createMockConnector(createUsers)
    const lower = vi.spyOn(postgresDialect.schema, 'lowerDesiredSchema')
    const db = createDatabase({ connector, schemas: [Users] })

    try {
      await db.migrate().plan()
      expect(lower).toHaveBeenCalledTimes(1)

      lower.mockClear()
      await db.migrate().execute()
      expect(lower).toHaveBeenCalledTimes(3)
    } finally {
      lower.mockRestore()
      await db.close()
    }
  })
})

describe('db.migrate() adapters and execution: treats omitted and public schemas as the same resolved registry target', () => {
  it('should treat omitted and public schemas as the same resolved registry target', async () => {
    const BareItems = defineTable(
      'items',
      { id: pipe(string(), column({ physicalType: { postgresql: 'uuid' } })) },
      { primaryKey: 'id' },
    )

    const PublicItems = defineTable(
      'items',
      { id: pipe(string(), column({ physicalType: { postgresql: 'uuid' } })) },
      { primaryKey: 'id', namespace: [{ role: 'schema', spelling: 'public' }] },
    )

    const db = createDatabase({
      connector: createMockConnector(),
      schemas: [BareItems, PublicItems],
    })

    const error = await db
      .migrate()
      .plan()
      .catch((cause: unknown) => cause)

    expect(error).toBeInstanceOf(MigrationError)

    expect(error).toMatchObject({
      stage: 'planning',
      outcome: 'unchanged',
      retryable: false,
    })

    expect((error as Error).message).toMatch(/migration planning failed/i)
    expect(JSON.stringify(error)).toMatch(/duplicate registered table/i)
    await db.close()
  })
})

describe('db.migrate() PostgreSQL lowering', () => {
  it('should resolve target-only table steps and compile dependencies', async () => {
    const connector = createMockConnector()
    const db = createDatabase({
      connector,
      schemas: [AppPosts, Memberships, AppUsers],
    })

    const statements = await previewSql(db.migrate())

    expect(statements.some((sql) => /create schema if not exists "app"/i.test(sql))).toBe(
      true,
    )

    expect(
      statements.find((sql) => /create table "app"\."memberships"/i.test(sql)),
    ).toContain('primary key ("orgId", "userId")')

    expect(statements.find((sql) => /foreign key \("authorId"\)/i.test(sql))).toContain(
      'references "app"."users" ("id")',
    )

    expect(
      statements.some((sql) =>
        /constraint ".*__[0-9a-f]{16}_pkey" primary key/i.test(sql),
      ),
    ).toBe(true)

    expect(
      statements.some((sql) =>
        /add constraint ".*__[0-9a-f]{16}_fkey" foreign key/i.test(sql),
      ),
    ).toBe(true)

    expect(connector.prepared).toEqual([])
    await db.close()
  })
})

describe('db.migrate() adapters and execution: keeps planning free of locking, transactions, and DDL', () => {
  it('should keep planning free of locking, transactions, and DDL', async () => {
    const connector = createMockConnector()
    const db = createDatabase({ connector, schemas: [Users] })

    await expect(db.migrate().plan()).resolves.toMatchObject({
      steps: [{ kind: 'create_table', target: relationTarget('public', 'users') }],
    })

    expect(connector.prepared).toEqual([])

    await db.close()
  })
})

describe('db.migrate() PostgreSQL lowering', () => {
  it('should reuse planned generated index names during AST lowering', async () => {
    const IndexedEvents = defineTable(
      'indexed_events',
      {
        id: pipe(string(), column({ physicalType: { postgresql: 'uuid' } })),
        createdAt: pipe(string(), column({ physicalType: { postgresql: 'text' } })),
      },
      { primaryKey: 'id', indexes: [{ columns: ['createdAt'] }] },
    )

    const connector = createMockConnector()
    const db = createDatabase({ connector, schemas: [IndexedEvents] })

    const plan = await db.migrate().plan()
    const index = plan.steps.find((step) => step.kind === 'create_index')
    expect(index?.kind).toBe('create_index')

    if (index?.kind !== 'create_index') throw new Error('Expected generated index step')

    const statements = await previewSql(db.migrate())

    expect(
      statements.some((sql) =>
        sql.includes(
          `create index "${index.target.index.spelling}" on "public"."indexed_events"`,
        ),
      ),
    ).toBe(true)

    expect(connector.prepared).toEqual([])
    await db.close()
  })
})

describe('db.migrate() lowering and rollback: preflights generated names against pg_class reservations', () => {
  it('should preflight generated names against pg_class reservations', async () => {
    const ReservedEvents = defineTable(
      'reserved_events',
      {
        id: pipe(string(), column({ physicalType: { postgresql: 'uuid' } })),
        payload: pipe(string(), column({ physicalType: { postgresql: 'text' } })),
      },
      { primaryKey: 'id', indexes: [{ columns: ['payload'] }] },
    )

    const identities = createCanonicalRelationIdentityModule({
      policy: POSTGRES_IDENTITY_POLICY,
      context: {
        writableDefault: [
          { role: 'database', spelling: 'test' },
          { role: 'schema', spelling: 'public' },
        ],
      },
    })

    const reservedName = generatedIndexName(
      identities.resolve({ relation: 'reserved_events' }),
      ['payload'],
      false,
      POSTGRES_PHYSICAL_NAMING,
    )

    const connector = createMockConnector({
      nameReservations: [{ schema: 'public', name: reservedName }],
    })

    const db = createDatabase({ connector, schemas: [ReservedEvents] })

    await expect(db.migrate().plan()).rejects.toThrow(/physical name collision/i)

    expect(connector.prepared).toEqual([])

    await db.close()
  })
})

describe('db.migrate() PostgreSQL lowering', () => {
  it('should lower additive unique-constraint steps with the planned naming profile', async () => {
    const UniqueUsers = defineTable(
      'users',
      {
        id: pipe(string(), column({ physicalType: { postgresql: 'uuid' } })),
        email: pipe(
          string(),
          column({ physicalType: { postgresql: 'text' }, unique: true }),
        ),
      },
      { primaryKey: 'id', namespace: [{ role: 'schema', spelling: 'public' }] },
    )

    const connector = createMockConnector({ tables: [matchingUsers()] })
    const db = createDatabase({
      connector,
      schemas: [UniqueUsers],
      migrationOwnership: [
        { kind: 'relation', relation: UniqueUsers, shape: 'additive' },
      ],
    })

    await expect(db.migrate().plan()).resolves.toMatchObject({
      steps: [
        {
          kind: 'add_unique_constraint',
          target: columnTarget('public', 'users', 'email'),
        },
      ],
    })

    const statements = await previewSql(db.migrate())

    expect(
      statements.some((sql) =>
        /add constraint ".*__[0-9a-f]{16}_key" unique \("email"\)/i.test(sql),
      ),
    ).toBe(true)

    expect(connector.prepared).toEqual([])
    await db.close()
  })
})

describe('db.migrate() PostgreSQL lowering', () => {
  it('should resolve an explicit registration default through canonical handle lookup', async () => {
    const TenantItems = defineTable(
      'items',
      { id: pipe(string(), column({ physicalType: { postgresql: 'uuid' } })) },
      { primaryKey: 'id' },
    )

    const connector = createMockConnector()
    const db = createDatabase({
      connector,
      schemas: [TenantItems],
      defaultNamespace: [{ role: 'schema', spelling: 'tenant' }],
    })

    await expect(db.migrate().plan()).resolves.toEqual({
      steps: [
        { kind: 'ensure_namespace', target: namespaceTarget('tenant') },
        { kind: 'create_table', target: relationTarget('tenant', 'items') },
      ],
    })

    const statements = await previewSql(db.migrate())

    expect(
      statements.some((sql) => /create schema if not exists "tenant"/i.test(sql)),
    ).toBe(true)

    expect(statements.some((sql) => /create table "tenant"\."items"/i.test(sql))).toBe(
      true,
    )

    expect(connector.prepared).toEqual([])
    await db.close()
  })
})

describe('db.migrate() PostgreSQL lowering', () => {
  it('should resolve dotted relation tuples through distinct canonical handle lookups', async () => {
    const DottedSchema = defineTable(
      'c',
      {
        id: pipe(string(), column({ physicalType: { postgresql: 'uuid' } })),
        schemaMarker: pipe(string(), column({ physicalType: { postgresql: 'text' } })),
      },
      { primaryKey: 'id', namespace: [{ role: 'schema', spelling: 'a.b' }] },
    )

    const DottedRelation = defineTable(
      'b.c',
      {
        id: pipe(string(), column({ physicalType: { postgresql: 'uuid' } })),
        relationMarker: pipe(string(), column({ physicalType: { postgresql: 'text' } })),
      },
      { primaryKey: 'id', namespace: [{ role: 'schema', spelling: 'a' }] },
    )

    const connector = createMockConnector()
    const db = createDatabase({
      connector,
      schemas: [DottedSchema, DottedRelation],
    })

    const statements = await previewSql(db.migrate())

    const dottedSchemaSql = statements.find((sql) =>
      /create table "a\.b"\."c"/i.test(sql),
    )

    const dottedRelationSql = statements.find((sql) =>
      /create table "a"\."b\.c"/i.test(sql),
    )

    expect(dottedSchemaSql).toBeDefined()
    expect(dottedRelationSql).toBeDefined()
    expect(dottedSchemaSql).toContain('"schemaMarker" text')
    expect(dottedSchemaSql).not.toContain('"relationMarker"')
    expect(dottedRelationSql).toContain('"relationMarker" text')
    expect(dottedRelationSql).not.toContain('"schemaMarker"')

    expect(connector.prepared).toEqual([])
    await db.close()
  })
})

describe('db.migrate() runtime rollback', () => {
  it('should check runtime data and roll back before setting NOT NULL', async () => {
    const RequiredUsers = defineTable(
      'users',
      {
        id: pipe(string(), column({ physicalType: { postgresql: 'uuid' } })),
        email: pipe(string(), column({ physicalType: { postgresql: 'text' } })),
      },
      { primaryKey: 'id', namespace: [{ role: 'schema', spelling: 'public' }] },
    )

    const connector = createMockConnector({
      tables: [
        matchingUsers({
          columns: [
            { name: 'id', dataType: 'uuid', isNullable: false },
            { name: 'email', dataType: 'text', isNullable: true },
          ],
        }),
      ],
      nullCount: 3,
    })

    const db = createDatabase({ connector, schemas: [RequiredUsers] })

    const error = await db
      .migrate()
      .execute()
      .catch((cause: unknown) => cause)

    expect(error).toBeInstanceOf(MigrationError)

    expect(error).toMatchObject({
      stage: 'precondition',
      outcome: 'unchanged',
      retryable: false,
    })

    expect((error as Error).message).toMatch(/PostgreSQL migration precondition failed/i)
    expect(JSON.stringify(error)).toMatch(/NULL values/i)
    expect(connector.prepared).toContain('begin isolation level repeatable read')
    expect(connector.prepared).toContain('rollback')
    expect(connector.prepared).not.toContain('commit')
    expect(connector.prepared.some((sql) => /set not null/i.test(sql))).toBe(false)

    await db.close()
  })
})

describe('db.migrate() runtime rollback: wraps executor errors, rolls back, and releases the lock', () => {
  it('should wrap executor errors, roll back, and release the lock', async () => {
    const connector = createMockConnector({
      writes: createUsers.writes,
      failure: new Error('executor rejected'),
    })

    const db = createDatabase({ connector, schemas: [Users] })

    const error = await db
      .migrate()
      .execute()
      .catch((cause: unknown) => cause)

    expect(error).toBeInstanceOf(MigrationError)

    expect(error).toMatchObject({
      stage: 'ddl',
      outcome: 'rolledBack',
      retryable: false,
    })

    expect((error as Error).message).toMatch(/PostgreSQL migration ddl failed/i)
    expect(JSON.stringify(error)).toContain('executor rejected')
    expect(connector.prepared).toContain('begin isolation level repeatable read')
    expect(connector.prepared).toContain('rollback')
    expect(connector.prepared).not.toContain('commit')
    expect(connector.prepared.some((sql) => /pg_advisory_unlock/i.test(sql))).toBe(true)

    await db.close()
  })
})

describe('db.migrate() policy and coordination', () => {
  it.each([-1, Number.POSITIVE_INFINITY, Number.NaN])(
    'should reject invalid lock timeout %s before opening an operation',
    async (lockTimeoutMs) => {
      const connector = createMockConnector()
      const db = createDatabase({ connector, schemas: [] })

      const error = await db
        .migrate()
        .execute({ lockTimeoutMs })
        .catch((cause: unknown) => cause)

      expect(error).toMatchObject({
        stage: 'lock',
        outcome: 'unchanged',
        retryable: false,
      })

      expect(connector.prepared).toEqual([])
      await db.close()
    },
  )
})

describe('db.migrate() policy and coordination: classifies authoritative catalog observation failures as introspection', () => {
  it('should classify authoritative catalog observation failures as introspection', async () => {
    const connector = createMockConnector()
    const db = createDatabase({ connector, schemas: [] })

    const defect = new TypeError('catalog observation failed')
    const originalStack = defect.stack
    vi.spyOn(postgresDialect.catalog, 'introspectCatalog').mockRejectedValueOnce(defect)

    const error = await db
      .migrate()
      .execute()
      .catch((cause: unknown) => cause)

    expect(error).toMatchObject({
      stage: 'introspection',
      outcome: 'unchanged',
      retryable: false,
      defect: true,
      cause: defect,
    })

    expect((error as MigrationError).cause).toBe(defect)
    expect(((error as MigrationError).cause as Error).stack).toBe(originalStack)

    expect((error as MigrationError).message).toBe(
      'PostgreSQL migration introspection failed: Migration introspection failed',
    )

    expect(connector.prepared).not.toContain('rollback')

    expect(connector.prepared.some((sql) => /^(?:create|alter|drop)\s/i.test(sql))).toBe(
      false,
    )

    await db.close()
  })
})

it('should preserve planning defects by identity and stack in preview', async () => {
  const migrationPlanning = await import('@/ddl/migrationPlan')
  const connector = createMockConnector()
  const db = createDatabase({ connector, schemas: [] })
  const defect = new TypeError('planning defect')
  const originalStack = defect.stack

  vi.spyOn(migrationPlanning, 'planMigration').mockImplementationOnce(() => {
    throw defect
  })

  const rejection = await db
    .migrate()
    .plan()
    .catch((cause: unknown) => cause)

  expect(rejection).toBe(defect)
  expect((rejection as Error).stack).toBe(originalStack)
  await db.close()
})

it.each([
  [
    'query',
    new QueryError({ message: 'preview query failed' }),
    'Migration introspection failed: preview query failed',
  ],
  [
    'driver',
    new DriverError({
      message: 'native detail must remain private',
      dialect: 'postgresql',
      sql: 'select 1',
      cause: new Error('native detail must remain private'),
      kind: 'unknown',
      retryable: false,
    }),
    'Migration introspection failed',
  ],
] as const)(
  'should format a raw %s failure at the preview boundary',
  async (_kind, cause, message) => {
    const builder = createMigrateBuilder({
      schemas: [],
      migration: postgresDialect.migration,
      runOperation: async () => {
        throw cause
      },
    })

    const rejection = await builder.plan().catch((error: unknown) => error)

    expect(rejection).toMatchObject({
      stage: 'introspection',
      outcome: 'unchanged',
      retryable: false,
      cause,
    })

    expect((rejection as MigrationError).message).toBe(message)
    expect(rejection).not.toHaveProperty('defect')
  },
)

it.each(['plan', 'dryRun'] as const)(
  'should preserve a desired-schema lowerer defect through migrate().%s()',
  async (terminal) => {
    const connector = createMockConnector()
    const db = createDatabase({ connector, schemas: [Users] })
    const defect = new TypeError('desired-schema lowerer failed')
    const stack = defect.stack

    const lower = vi
      .spyOn(postgresDialect.schema, 'lowerDesiredSchema')
      .mockImplementation(() => {
        throw defect
      })

    try {
      const failure = await db
        .migrate()
        [terminal]()
        .catch((cause: unknown) => cause)

      expect(failure).toBe(defect)
      expect(defect.stack).toBe(stack)
    } finally {
      lower.mockRestore()
      await db.close()
    }
  },
)

it('should retain the original desired-schema lowerer defect in migration execution', async () => {
  const connector = createMockConnector()
  const db = createDatabase({ connector, schemas: [Users] })
  const defect = new TypeError('desired-schema lowerer failed')
  const stack = defect.stack

  const lower = vi
    .spyOn(postgresDialect.schema, 'lowerDesiredSchema')
    .mockImplementation(() => {
      throw defect
    })

  try {
    const failure = await db
      .migrate()
      .execute()
      .catch((cause: unknown) => cause)

    expect(failure).toMatchObject({
      _tag: 'MigrationError',
      defect: true,
      stage: 'planning',
      outcome: 'unchanged',
      cause: defect,
    })

    expect((failure as MigrationError).cause).toBe(defect)
    expect(defect.stack).toBe(stack)
  } finally {
    lower.mockRestore()
    await db.close()
  }
})

/** Injects one provider-release rejection after the real session releases. */
function releaseFailingProvider(
  connector: Connector,
  releaseFailure: unknown,
): OperationSessionProvider {
  const provider = postgresDialect.operations.createSessionProvider(
    connector,
    postgresDialect.id,
  )

  return {
    nativeTransactions: true,
    async open() {
      const session = await provider.open()

      return {
        get identity() {
          return session.identity
        },
        query: (query) => session.query(query),
        run: (query) => session.run(query),
        cancel: () => session.cancel(),
        async release(disposition) {
          await session.release(disposition)
          throw releaseFailure
        },
      }
    },
    close: () => provider.close(),
  }
}

it('should expose the original preview defect and provider cleanup in one failure', async () => {
  const migrationPlanning = await import('@/ddl/migrationPlan')
  const connector = createMockConnector()
  const releaseFailure = new Error('provider release failed')

  const db = createDatabase({
    connector,
    schemas: [],
    operationSessionProvider: releaseFailingProvider(connector, releaseFailure),
  })

  const defect = new TypeError('planning defect with provider cleanup failure')
  const originalStack = defect.stack

  vi.spyOn(migrationPlanning, 'planMigration').mockImplementationOnce(() => {
    throw defect
  })

  const rejection = await db
    .migrate()
    .plan()
    .catch((cause: unknown) => cause)

  expect(rejection).toBeInstanceOf(MigrationError)
  expect((rejection as MigrationError).cause).toBe(defect)
  expect(((rejection as MigrationError).cause as Error).stack).toBe(originalStack)
  expect(getOperationReleaseCleanupFailures(rejection)).toContain(releaseFailure)

  expect(JSON.parse(JSON.stringify(rejection))).toMatchObject({
    stage: 'sessionCleanup',
    defect: true,
    cause: { message: defect.message, stack: originalStack },
    cleanupFailures: [
      {
        stage: 'sessionCleanup',
        cause: { message: releaseFailure.message, stack: releaseFailure.stack },
      },
    ],
  })

  await db.close()
})

it('should keep a primitive preview defect structured when provider release also fails', async () => {
  const migrationPlanning = await import('@/ddl/migrationPlan')
  const connector = createMockConnector()
  const releaseFailure = new Error('provider release failed')
  const db = createDatabase({
    connector,
    schemas: [],
    operationSessionProvider: releaseFailingProvider(connector, releaseFailure),
  })

  vi.spyOn(migrationPlanning, 'planMigration').mockImplementationOnce(() => {
    throw 'primitive planning defect'
  })

  const rejection = await db
    .migrate()
    .plan()
    .catch((cause: unknown) => cause)

  expect(rejection).toMatchObject({
    defect: true,
    stage: 'sessionCleanup',
    outcome: 'unchanged',
    retryable: false,
    cause: 'primitive planning defect',
    cleanupFailures: [{ stage: 'sessionCleanup', cause: releaseFailure }],
  })

  expect((rejection as MigrationError).message).toBe('Migration session cleanup failed')
  await db.close()
})

it('should report provider release SchemaError after an applied migration as session cleanup', async () => {
  const connector = createMockConnector(createUsers)
  const releaseFailure = new SchemaError({ message: 'provider release failed' })
  const db = createDatabase({
    connector,
    schemas: [Users],
    operationSessionProvider: releaseFailingProvider(connector, releaseFailure),
  })

  const rejection = await db
    .migrate()
    .execute()
    .catch((cause: unknown) => cause)

  expect(rejection).toBeInstanceOf(MigrationError)

  expect(rejection).toMatchObject({
    stage: 'sessionCleanup',
    outcome: 'applied',
    retryable: false,
    cause: releaseFailure,
    cleanupFailures: [{ stage: 'sessionCleanup', cause: releaseFailure }],
  })

  expect(rejection).not.toHaveProperty('defect')

  expect((rejection as MigrationError).message).toBe(
    'Migration session cleanup failed: provider release failed',
  )

  expect(connector.prepared).toContain('commit')
  await db.close()
})

it('should preserve a pre-existing defect MigrationError and its cleanup evidence in preview', async () => {
  const migrationPlanning = await import('@/ddl/migrationPlan')
  const connector = createMockConnector()
  const db = createDatabase({ connector, schemas: [] })
  const cleanupCause = new Error('provider release failed')
  const expected = new MigrationError({
    message: 'structured planning defect',
    defect: true,
    stage: 'planning',
    outcome: 'unchanged',
    retryable: false,
    cleanupFailures: [{ stage: 'sessionCleanup', cause: cleanupCause }],
  })

  vi.spyOn(migrationPlanning, 'planMigration').mockImplementationOnce(() => {
    throw expected
  })

  const rejection = await db
    .migrate()
    .plan()
    .catch((cause: unknown) => cause)

  expect(rejection).toBe(expected)

  expect(rejection).toMatchObject({
    defect: true,
    stage: 'planning',
    cleanupFailures: [{ stage: 'sessionCleanup', cause: cleanupCause }],
  })

  expect(rejection).not.toHaveProperty('cause')
  await db.close()
})

it('should preserve an explicitly undefined cause when preview adds a stage', async () => {
  const migrationPlanning = await import('@/ddl/migrationPlan')
  const connector = createMockConnector()
  const db = createDatabase({ connector, schemas: [] })
  const expected = new MigrationError({
    message: 'defect with explicit undefined cause',
    cause: undefined,
    defect: true,
    outcome: 'unchanged',
    retryable: false,
    cleanupFailures: [],
  })

  vi.spyOn(migrationPlanning, 'planMigration').mockImplementationOnce(() => {
    throw expected
  })

  const rejection = await db
    .migrate()
    .plan()
    .catch((cause: unknown) => cause)

  expect(rejection).toMatchObject({ defect: true, stage: 'planning' })

  expect((rejection as MigrationError).message).toBe(
    'Migration planning failed: defect with explicit undefined cause',
  )

  expect(Object.hasOwn(rejection as object, 'cause')).toBe(true)
  expect((rejection as MigrationError).cause).toBeUndefined()
  expect(Object.hasOwn(expected, 'cause')).toBe(true)
  expect(expected.cause).toBeUndefined()
  expect((rejection as MigrationError).cleanupFailures).toEqual([])
  await db.close()
})

it('should retain the planning stage when execution wraps a planning defect', async () => {
  const migrationPlanning = await import('@/ddl/migrationPlan')
  const connector = createMockConnector()
  const db = createDatabase({ connector, schemas: [] })
  const defect = new TypeError('execution planning defect')
  const originalStack = defect.stack

  vi.spyOn(migrationPlanning, 'planMigration').mockImplementationOnce(() => {
    throw defect
  })

  const rejection = await db
    .migrate()
    .execute()
    .catch((cause: unknown) => cause)

  expect(rejection).toMatchObject({
    stage: 'planning',
    outcome: 'unchanged',
    defect: true,
  })

  expect((rejection as MigrationError).cause).toBe(defect)
  expect(((rejection as MigrationError).cause as Error).stack).toBe(originalStack)

  expect((rejection as MigrationError).message).toBe(
    'PostgreSQL migration planning failed: Migration planning failed',
  )

  await db.close()
})

describe('db.migrate() policy and coordination: executes no DDL when whole-plan lowering reports a capability issue', () => {
  it('should execute no DDL when whole-plan lowering reports a capability issue', async () => {
    const connector = createMockConnector()
    const db = createDatabase({ connector, schemas: [Users] })
    const capabilityIssues = [
      {
        code: 'compile_failure' as const,
        message: 'deterministic capability failure',
        sourceStepIndexes: [2, 0],
      },
      {
        code: 'invalid_target' as const,
        message: 'second deterministic capability failure',
        sourceStepIndexes: [2],
      },
    ]

    vi.spyOn(postgresDialect.migration, 'lower').mockReturnValueOnce({
      issues: capabilityIssues,
    })

    const error = await db
      .migrate()
      .execute()
      .catch((cause: unknown) => cause)

    expect(error).toMatchObject({
      stage: 'lowering',
      outcome: 'unchanged',
      retryable: false,
      sourceStepIndexes: [0, 2],
    })

    expect((error as { capabilityIssues?: unknown }).capabilityIssues).toEqual(
      capabilityIssues,
    )

    expect(connector.prepared).not.toContain('rollback')

    expect(
      connector.prepared.filter((sql) => /^(?:create|alter|drop)\s/i.test(sql)),
    ).toHaveLength(0)

    await db.close()
  })
})

describe('db.migrate() permissions and coordination', () => {
  it('should keep allow permissions out of planning', async () => {
    const connector = createMockConnector({ tables: destructiveCatalog() })
    const db = createDatabase({ connector, schemas: [Users] })

    const plan = await db.migrate().plan()
    const allowed = await db
      .migrate()
      .allow('dangerouslyDropColumn', 'dropIndex', 'dropTable')
      .plan()

    expect(allowed).toEqual(plan)
    expect(plan.steps.map((step) => step.kind)).toEqual(['drop_index', 'drop_column'])

    await db.close()
  })
})

/** Plans the index and column drops before granting either permission. */
async function planDestructiveMigration(allowed = false) {
  const connector = createMockConnector({
    tables: destructiveCatalog(),
    ...(allowed ? dropLegacy : {}),
  })

  const db = createDatabase({ connector, schemas: [Users] })
  onTestFinished(() => db.close())

  const migration = db.migrate()
  const plan = await migration.plan()
  const dropIndex = plan.steps.find((step) => step.kind === 'drop_index')
  const dropColumn = plan.steps.find((step) => step.kind === 'drop_column')

  if (dropIndex?.kind !== 'drop_index') throw new Error('expected an index drop')
  if (dropColumn?.kind !== 'drop_column') throw new Error('expected a column drop')

  return {
    connector,
    migration,
    plan,
    index: dropIndex.target,
    column: dropColumn.target,
  }
}

const mismatchedIndexGrants: {
  mismatch: string
  grant: (target: MigrationIndexTarget) => MigrationIndexTarget
}[] = [
  {
    mismatch: 'another index on the same relation',
    grant: (target) => ({ ...target, index: identifier('other_idx') }),
  },
  {
    mismatch: 'another relation',
    grant: (target) => ({
      ...target,
      relation: { ...target.relation, relation: identifier('other') },
    }),
  },
  {
    mismatch: 'a different schema identifier',
    grant: (target) => ({
      ...target,
      relation: {
        ...target.relation,
        namespace: target.relation.namespace.map((segment) =>
          segment.role === 'schema'
            ? { ...segment, identifier: identifier('other') }
            : segment,
        ),
      },
    }),
  },
  {
    mismatch: 'a missing schema segment',
    grant: (target) => {
      const namespace = [...target.relation.namespace]
      Reflect.deleteProperty(
        namespace,
        namespace.findIndex((segment) => segment.role === 'schema'),
      )

      return { ...target, relation: { ...target.relation, namespace } }
    },
  },
]

describe('db.migrate() exact target permissions', () => {
  it('should authorize the planned index and column drops without changing the plan', async () => {
    const { connector, migration, plan, index, column } =
      await planDestructiveMigration(true)

    const scoped = migration
      .allowFor(index, 'dropIndex')
      .allowFor(column, 'dangerouslyDropColumn')

    expect(await scoped.plan()).toEqual(plan)
    await scoped.execute()
    expect(connector.prepared.some((sql) => /^drop index/i.test(sql))).toBe(true)
  })

  it('should reject a target grant whose target kind does not match the operation', async () => {
    const { migration, index } = await planDestructiveMigration()

    expect(() => migration.allowFor(index, 'dropTable')).toThrow(
      /requires a relation target/,
    )
  })

  it.each(mismatchedIndexGrants)(
    'should reject a dropIndex grant for $mismatch before DDL',
    async ({ grant }) => {
      const { connector, migration, index, column } = await planDestructiveMigration()

      await expect(
        migration
          .allowFor(grant(index), 'dropIndex')
          .allowFor(column, 'dangerouslyDropColumn')
          .execute(),
      ).rejects.toMatchObject({
        stage: 'permission',
        outcome: 'unchanged',
        message: expect.stringMatching(/requires allow\('dropIndex'\)/i) as unknown,
      })

      expect(
        connector.prepared.some((sql) => /^(?:create|alter|drop)\s/i.test(sql)),
      ).toBe(false)
    },
  )
})

describe('db.migrate() permissions and coordination', () => {
  it('should reject missing drop permissions by default before lowering or DDL', async () => {
    const connector = createMockConnector({ tables: destructiveCatalog() })
    const db = createDatabase({ connector, schemas: [Users] })
    const lower = vi.spyOn(postgresDialect.migration, 'lower')

    const error = await db
      .migrate()
      .execute()
      .catch((cause: unknown) => cause)

    expect(error).toMatchObject({
      stage: 'permission',
      outcome: 'unchanged',
      retryable: false,
    })

    expect((error as Error).message).toMatch(/allow\('dropIndex'\)/i)
    expect(connector.prepared).not.toContain('begin isolation level repeatable read')
    expect(connector.prepared).not.toContain('rollback')
    expect(lower).not.toHaveBeenCalled()
    expect(connector.prepared.some((sql) => /^(?:alter|drop)\s/i.test(sql))).toBe(false)

    await db.close()
  })

  it('should let sync drop indexes with an explicit dangerous column override', async () => {
    const connector = createMockConnector({ tables: destructiveCatalog(), ...dropLegacy })
    const db = createDatabase({ connector, schemas: [Users] })
    const migration = db.migrate().policy('sync').allow('dangerouslyDropColumn')

    await migration.execute()

    expect(connector.prepared.some((sql) => /^drop index/i.test(sql))).toBe(true)
    expect(connector.prepared.some((sql) => /drop column/i.test(sql))).toBe(true)

    await db.close()
  })

  it('should reject destructive steps under expand-only even when every kind is allowed', async () => {
    const connector = createMockConnector({ tables: destructiveCatalog() })
    const db = createDatabase({ connector, schemas: [Users] })
    const error = await db
      .migrate()
      .policy('expand-only')
      .allow('dangerouslyDropColumn', 'dropIndex', 'dropTable')
      .execute()
      .catch((cause: unknown) => cause)

    expect(error).toMatchObject({ stage: 'permission', outcome: 'unchanged' })

    expect(connector.prepared.some((sql) => /^(?:create|alter|drop)\s/i.test(sql))).toBe(
      false,
    )

    await db.close()
  })
})

describe('db.migrate() expand-only additive execution', () => {
  it('should execute an additive migration against an empty catalog under expand-only', async () => {
    const connector = createMockConnector(createUsers)
    const db = createDatabase({ connector, schemas: [Users] })

    await expect(db.migrate().policy('expand-only').execute()).resolves.toBeUndefined()
    expect(connector.prepared.some((sql) => /^create table/i.test(sql))).toBe(true)
    await db.close()
  })
})

describe('db.migrate() permissions and coordination: normalizes a plain nonconforming adapter failure as unknown and discards', () => {
  it('should normalize a plain nonconforming adapter failure as unknown and discard', async () => {
    const connector = createMockConnector()
    const db = createDatabase({ connector, schemas: [] })

    const adapterFailure = new Error('plain adapter failure')
    vi.spyOn(postgresDialect.migration, 'execute').mockRejectedValueOnce(adapterFailure)

    const error = await db
      .migrate()
      .execute()
      .catch((cause: unknown) => cause)

    expect(error).toMatchObject({
      _tag: 'MigrationError',
      stage: 'ddl',
      outcome: 'unknown',
      retryable: false,
    })

    expect((error as Error).message).toBe('Migration DDL execution failed')
    expect((error as MigrationError).cause).toBe(adapterFailure)
    await db.close()
  })
})

const AuditEvents = defineTable(
  'audit_events',
  { id: pipe(string(), column({ physicalType: { postgresql: 'uuid' } })) },
  { primaryKey: 'id', namespace: [{ role: 'schema', spelling: 'public' }] },
)

describe('db.migrate() permissions and coordination: executes the complete plan with all required permissions', () => {
  it('should execute the complete plan with all required permissions', async () => {
    const connector = createMockConnector({
      tables: destructiveCatalog(),
      writes: [
        'create table "public"."audit_events"',
        ...dropLegacy.writes,
        'drop table "public"."orphan"',
      ],
      after: [
        matchingUsers(),
        {
          schema: 'public',
          name: 'audit_events',
          columns: [{ name: 'id', dataType: 'uuid', isNullable: false }],
          primaryKey: { name: 'audit_events_pkey', columns: ['id'] },
        },
      ],
    })

    const db = createDatabase({
      connector,
      schemas: [Users, AuditEvents],
      migrationOwnership: [
        {
          kind: 'absentRelation',
          relation: {
            namespace: [{ role: 'schema', spelling: 'public' }],
            relation: 'orphan',
          },
        },
      ],
    })

    await db.migrate().allow('dangerouslyDropColumn', 'dropIndex', 'dropTable').execute()

    expect(
      connector.prepared.some((sql) => /create table .*"audit_events"/i.test(sql)),
    ).toBe(true)

    expect(
      connector.prepared.some((sql) => /drop index .*"users_legacy_idx"/i.test(sql)),
    ).toBe(true)

    expect(connector.prepared.some((sql) => /drop column "legacy"/i.test(sql))).toBe(true)

    expect(connector.prepared.some((sql) => /drop table .*"orphan"/i.test(sql))).toBe(
      true,
    )

    await db.close()
  })
})

describe('db.migrate() permissions and coordination: executes the complete plan with all required permissions: locks before fresh introspection and always unlocks', () => {
  it('should lock before fresh introspection and always unlock', async () => {
    const observed = { tables: [matchingUsers()] }
    const connector = createMockConnector(observed)
    const db = createDatabase({ connector, schemas: [Users] })

    await expect(db.migrate().plan()).resolves.toEqual({ steps: [] })
    connector.events.length = 0
    const changed = matchingUsers()
    changed.columns.push({ name: 'legacy', dataType: 'text', isNullable: true })
    observed.tables = [changed]

    await expect(db.migrate().execute()).rejects.toThrow(/dangerouslyDropColumn/i)

    const lock = connector.events.findIndex((sql) => /pg_try_advisory_lock\(/i.test(sql))

    const transaction = connector.events.findIndex((sql) =>
      /^begin isolation level repeatable read$/i.test(sql),
    )

    const introspection = connector.events.findIndex(
      (sql, index) => index > transaction && sql === 'catalog',
    )

    const unlock = connector.events.findIndex((sql) => /pg_advisory_unlock\(/i.test(sql))

    expect(lock).toBeGreaterThanOrEqual(0)
    expect(transaction).toBeGreaterThan(lock)
    expect(introspection).toBeGreaterThan(transaction)
    expect(unlock).toBeGreaterThan(introspection)
    expect(connector.prepared).toContain('begin isolation level repeatable read')

    await db.close()
  })
})

it('should retain a raw schema failure as primary when execution session cleanup also fails', async () => {
  const migrationPlanning = await import('@/ddl/migrationPlan')
  const connector = createMockConnector()
  const primary = new SchemaError({ message: 'invalid authored schema' })
  const releaseFailure = new Error('provider release failed')
  const db = createDatabase({
    connector,
    schemas: [],
    operationSessionProvider: releaseFailingProvider(connector, releaseFailure),
  })

  vi.spyOn(migrationPlanning, 'planMigration').mockImplementationOnce(() => {
    throw primary
  })

  try {
    const rejection = await db
      .migrate()
      .execute()
      .catch((cause: unknown) => cause)

    expect(rejection).toBeInstanceOf(MigrationError)
    const failure = rejection as MigrationError
    expect(failure.cause).toBe(primary)
    expect(failure.defect).toBeUndefined()
    expect(failure.outcome).toBe('unchanged')

    expect(failure.cleanupFailures).toEqual([
      { stage: 'sessionCleanup', cause: releaseFailure },
    ])

    expect(connector.prepared).not.toContain('rollback')
  } finally {
    await db.close()
  }
})
