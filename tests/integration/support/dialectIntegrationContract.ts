import {
  array,
  bigint,
  boolean,
  date,
  integer,
  intersect,
  isoDate,
  isoDateTime,
  isoDateTimeSecond,
  isoTime,
  isoTimeSecond,
  isoTimestamp,
  literal,
  null as nullSchema,
  nullable,
  nullish,
  number,
  object,
  optional,
  parseBoolean,
  parseJson,
  pipe,
  record,
  safeParse,
  string,
  toBoolean,
  toDate,
  toNumber,
  toString,
  transform,
  tuple,
  union,
  variant,
} from 'valibot'
import { beforeAll, describe, expect, expectTypeOf, it } from 'vitest'
import { z } from 'zod'

import type { Db, InferInsert, InferSelect, InferUpdate } from '@/index'
import {
  DriverError,
  ValidationError,
  add,
  alias,
  column,
  defineTable,
  eq,
  excluded,
  exists,
  inQuery,
  not,
  outer,
  reference,
  scalar,
} from '@/index'
import type { AnyTable } from '@/types/tableHandle'
import { column as zodColumn, defineTable as zodTable } from '@/zod'

import { assertZodCompositeStorage } from './zodComposites'
import { assertZodReferences } from './zodReferences'
import { assertZodScalarStorage } from './zodScalars'
import { assertAsyncReturningDecoder, assertZodStorageCodecs } from './zodStorageCodecs'

const integrationCapabilityNames = [
  'lifecycle',
  'query',
  'transaction',
  'migration',
  'convergence',
] as const

type IntegrationCapabilityName = (typeof integrationCapabilityNames)[number]

type IntegrationCapability =
  | Readonly<{ state: 'supported' }>
  | Readonly<{ state: 'unsupported'; reason: string }>

type IntegrationScenarioRegistrar = (title: string, test: () => Promise<void>) => void

interface DialectIntegrationAdapter {
  readonly name: string
  readonly dialectId: string
  readonly capabilities: Readonly<
    Record<IntegrationCapabilityName, IntegrationCapability>
  >
  /** Checks that the integration database is available before contract scenarios run. */
  readiness(): Promise<void>
  /**
   * Runs the shared integration scenario with the adapter's isolated database client.
   *
   * @param schemas - Registered table handles defining the desired schema.
   * @param callback - Work to run within the owned client or session scope.
   *
   * @returns The callback value after the operation and required cleanup complete.
   */
  withDatabase<const TSchemas extends readonly AnyTable[], TResult>(
    schemas: TSchemas,
    callback: (
      context: Readonly<{
        db: Db<TSchemas>
        nativeSql(sql: string): Promise<void>
        readColumnTypes(table: string): Promise<Record<string, string>>
      }>,
    ) => Promise<TResult>,
  ): Promise<TResult>
}

/** Rejects incomplete or unexplained integration capability declarations. */
function validateDialectIntegrationCapabilities(
  capabilities: Readonly<Record<IntegrationCapabilityName, IntegrationCapability>>,
): void {
  for (const name of integrationCapabilityNames) {
    const capability = (
      capabilities as Partial<Record<IntegrationCapabilityName, IntegrationCapability>>
    )[name]

    if (!capability) {
      throw new Error(`Integration capability declaration omits ${name}`)
    }

    if (capability.state === 'unsupported' && capability.reason.trim().length === 0) {
      throw new Error(`Integration capability ${name} needs a non-empty reason`)
    }
  }
}

const ContractRecords = defineTable(
  'contract_records',
  {
    id: pipe(
      number(),
      integer(),
      column({ generation: { kind: 'identity', mode: 'byDefault' } }),
    ),
    label: string(),
    active: pipe(
      boolean(),
      column({ databaseDefault: { kind: 'literal', value: true } }),
    ),
  },
  { primaryKey: 'id', indexes: [{ columns: ['label'], unique: true }] },
)

const ContractScopedRecords = defineTable(
  'contract_scoped_records',
  {
    id: pipe(
      number(),
      integer(),
      column({ generation: { kind: 'identity', mode: 'byDefault' } }),
    ),
    scope: string(),
    key: string(),
    value: string(),
  },
  {
    primaryKey: 'id',
    indexes: [{ columns: ['scope', 'key'], unique: true }],
  },
)

const ContractParents = defineTable(
  'contract_parents',
  {
    id: pipe(number(), integer()),
  },
  { primaryKey: 'id' },
)

const ContractFailures = defineTable(
  'contract_failures',
  {
    id: pipe(number(), integer()),
    value: nullable(string()),
    owner: pipe(number(), integer()),
  },
  { primaryKey: 'id', indexes: [{ columns: ['value'], unique: true }] },
)

const ContractTemporal = defineTable(
  'contract_temporal',
  {
    id: pipe(string(), isoDate()),
    minuteTime: pipe(string(), isoTime()),
    secondTime: pipe(string(), isoTimeSecond()),
    minuteLocal: pipe(string(), isoDateTime()),
    secondLocal: pipe(string(), isoDateTimeSecond()),
    instant: pipe(string(), isoTimestamp()),
    nullableInstant: nullable(
      pipe(
        string(),
        isoTimestamp(),
        column({
          physicalType: { postgresql: 'timestamp with time zone', sqlite: 'VARCHAR(40)' },
        }),
      ),
    ),
    asDate: date(),
    convertedDate: pipe(string(), isoTimestamp(), toDate()),
  },
  { primaryKey: 'id' },
)

const ContractTemporalReference = defineTable(
  'contract_temporal_reference',
  { id: string(), temporalId: nullable(reference(ContractTemporal, 'id')) },
  { primaryKey: 'id' },
)

const CONTRACT_TEMPORAL_TABLES = [ContractTemporal, ContractTemporalReference] as const
type TemporalDb = Db<typeof CONTRACT_TEMPORAL_TABLES>

const ContractKnownOutputs = defineTable(
  'contract_known_outputs',
  {
    id: string(),
    numeric: pipe(string(), toNumber()),
    truthy: pipe(string(), toBoolean()),
    parsed: pipe(string(), parseBoolean()),
    rendered: pipe(number(), toString()),
    recovered: pipe(
      string(),
      transform((value) => value.length),
      number(),
    ),
    payload: pipe(string(), parseJson(), object({ count: number() })),
    list: array(number()),
    pair: tuple([string(), number()]),
    dictionary: record(string(), boolean()),
  },
  { primaryKey: 'id' },
)

type KnownOutputInput = {
  id: string
  numeric: string
  truthy: string
  parsed: string
  rendered: number
  recovered: string
  payload: string
  list: number[]
  pair: [string, number]
  dictionary: Record<string, boolean>
}

type KnownOutputRow = {
  id: string
  numeric: number
  truthy: boolean
  parsed: boolean
  rendered: string
  recovered: number
  payload: { count: number }
  list: number[]
  pair: [string, number]
  dictionary: Record<string, boolean>
}

expectTypeOf<InferInsert<typeof ContractKnownOutputs>>().toEqualTypeOf<KnownOutputInput>()

expectTypeOf<InferUpdate<typeof ContractKnownOutputs>>().toEqualTypeOf<
  Partial<KnownOutputInput>
>()

expectTypeOf<InferSelect<typeof ContractKnownOutputs>>().toEqualTypeOf<KnownOutputRow>()

const knownOutputInput: KnownOutputInput = {
  id: 'one',
  numeric: '1.5',
  truthy: 'yes',
  parsed: 'false',
  rendered: 42,
  recovered: 'four',
  payload: '{"count":7}',
  list: [1, 2],
  pair: ['first', 3],
  dictionary: { enabled: true },
}

const knownOutputRow: KnownOutputRow = {
  id: 'one',
  numeric: 1.5,
  truthy: true,
  parsed: false,
  rendered: '42',
  recovered: 4,
  payload: { count: 7 },
  list: [1, 2],
  pair: ['first', 3],
  dictionary: { enabled: true },
}

const ContractComposite = defineTable(
  'contract_composite',
  {
    id: union([literal('one'), literal('two')]),
    value: pipe(
      union([string(), nullSchema()]),
      column({ physicalType: { postgresql: 'varchar(30)', sqlite: 'TEXT' } }),
    ),
    integerValue: union([pipe(number(), integer()), literal(2)]),
    realValue: union([pipe(number(), integer()), number()]),
    bigValue: union([bigint(), literal(42n)]),
    when: union([date(), date()]),
    merged: intersect([object({ name: string() }), object({ age: number() })]),
    defaulted: optional(union([string(), string()]), 'fallback'),
    payload: variant('kind', [
      object({ kind: literal('text'), text: string() }),
      object({ kind: literal('count'), count: number() }),
    ]),
  },
  { primaryKey: 'id' },
)

const ContractCompositeRef = defineTable(
  'contract_composite_ref',
  {
    id: string(),
    compositeId: reference(ContractComposite, 'id'),
  },
  { primaryKey: 'id' },
)

const ContractCompositeNullableDefault = defineTable(
  'contract_composite_nullable_default',
  {
    id: string(),
    value: pipe(
      union([nullable(string(), 'fallback'), string()]),
      column({ databaseDefault: { kind: 'literal', value: null } }),
    ),
  },
  { primaryKey: 'id' },
)

const ContractCompositeNullableDefaultRoot = defineTable(
  'contract_composite_nullable_default_root',
  { id: string() },
  { primaryKey: 'id' },
)

const CONTRACT_COMPOSITE_TABLES = [ContractComposite, ContractCompositeRef] as const
type CompositeDb = Db<typeof CONTRACT_COMPOSITE_TABLES>

const ContractMappedJsonComposite = defineTable(
  'contract_mapped_json_composite',
  {
    id: string(),
    value: pipe(
      union([object({ at: date() }), object({ at: date() })]),
      column({
        physicalType: { postgresql: 'jsonb', sqlite: 'JSON' },
        mapParam: (value) =>
          JSON.stringify({ at: (value as { at: Date }).at.toISOString() }),
        mapResult: (value) => {
          const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value
          return { at: new Date((parsed as { at: string }).at) }
        },
      }),
    ),
  },
  { primaryKey: 'id' },
)

const recoveredJsonBranch = pipe(
  object({ at: date(), label: string() }),
  object({ at: pipe(date(), toString()), label: string() }),
)

const ContractRecoveredJsonComposite = defineTable(
  'contract_recovered_json_composite',
  { id: string(), value: union([recoveredJsonBranch, recoveredJsonBranch]) },
  { primaryKey: 'id' },
)

expectTypeOf<
  InferInsert<typeof ContractRecoveredJsonComposite>['value']
>().toEqualTypeOf<{
  at: Date
  label: string
}>()

expectTypeOf<
  InferSelect<typeof ContractRecoveredJsonComposite>['value']
>().toEqualTypeOf<{
  at: string
  label: string
}>()

const ContractTransformedNull = defineTable(
  'contract_transformed_null',
  {
    id: string(),
    convertedNumber: pipe(nullable(string()), toNumber()),
    convertedString: pipe(nullable(string()), toString()),
    convertedNullish: pipe(
      nullish(string()),
      toString(),
      column({ databaseDefault: { kind: 'literal', value: 'fallback' } }),
    ),
    convertedUnion: pipe(union([string(), nullSchema()]), toString(), string()),
    ordinaryNullable: nullable(string()),
  },
  { primaryKey: 'id' },
)

const ContractNullableOutput = defineTable(
  'contract_nullable_output',
  {
    id: string(),
    value: pipe(
      string(),
      transform((value): number | null => (value === 'null' ? null : Number(value))),
      nullable(number()),
    ),
  },
  { primaryKey: 'id' },
)

const convertedNullOutput = {
  id: 'insert-null',
  convertedNumber: 0,
  convertedString: 'null',
  convertedNullish: 'null',
  convertedUnion: 'null',
  ordinaryNullable: null,
}

/** Returns whether every capability required for an integration scenario is supported. */
function shouldRegisterDialectIntegrationScenario(
  capabilities: DialectIntegrationAdapter['capabilities'],
  required: readonly IntegrationCapabilityName[],
): boolean {
  return !required.some((capability) => capabilities[capability].state === 'unsupported')
}

/** Registers dialect integration scenario checks against the selected dialect contract. */
function registerDialectIntegrationScenario(
  adapter: Pick<DialectIntegrationAdapter, 'capabilities'>,
  capabilities: readonly IntegrationCapabilityName[],
  title: string,
  test: () => Promise<void>,
  register: IntegrationScenarioRegistrar = (scenarioTitle, scenarioTest) =>
    it(scenarioTitle, scenarioTest),
): void {
  // Unsupported capabilities do not register a scenario. This keeps the suite
  // free of skipped tests while the adapter capability declaration remains the
  // source of truth for the omitted behavior.
  if (!shouldRegisterDialectIntegrationScenario(adapter.capabilities, capabilities))
    return

  register(title, test)
}

/**
 * Registers the scenario that commits and rolls back root transactions.
 *
 * @param adapter - Adapter supplying the dialect behavior exercised by shared contract
 *   scenarios.
 */
function registerTransactionIntegration(adapter: DialectIntegrationAdapter) {
  registerDialectIntegrationScenario(
    adapter,
    ['transaction', 'migration', 'query'],
    'should commit and roll back root transactions',
    async () => {
      await adapter.withDatabase([ContractRecords], async ({ db }) => {
        await db.migrate().execute()

        await db.transaction(async (trx) => {
          await trx.insert(ContractRecords).values({ label: 'committed' }).execute()
        })

        await expect(
          db.transaction(async (trx) => {
            await trx.insert(ContractRecords).values({ label: 'rolled back' }).execute()
            throw new Error('rollback requested')
          }),
        ).rejects.toThrow('rollback requested')

        await expect(db.from(ContractRecords).execute()).resolves.toMatchObject([
          { label: 'committed' },
        ])
      })
    },
  )
}

/** Verifies portable wrapper context and recursive native diagnostics. */
function assertContextualDriverFailure(
  failure: unknown,
  adapter: DialectIntegrationAdapter,
  secret: string,
): void {
  expect(failure).toBeInstanceOf(DriverError)

  expect(failure).toMatchObject({
    _tag: 'DriverError',
    dialect: adapter.dialectId,
    kind: 'uniqueViolation',
    retryable: false,
  })

  const error = failure as DriverError
  expect(typeof error.code).toBe('string')
  expect(error.cause).toBeInstanceOf(Error)
  expect(error.sql).not.toContain(secret)
  expect(failure).not.toHaveProperty('params')
  expect(error.message).toContain('insert into')
  expect(error.message).toContain('contract_records')
  expect(error.message).not.toContain(secret)

  expect(JSON.parse(JSON.stringify(error))).toMatchObject({
    _tag: 'DriverError',
    message: expect.stringContaining('insert into') as string,
    cause: { message: expect.any(String) as string, code: error.code },
  })
}

/** Verifies database failures through the same public client path for both dialects. */
function registerDriverErrorIntegration(adapter: DialectIntegrationAdapter): void {
  registerDialectIntegrationScenario(
    adapter,
    ['migration', 'query', 'transaction'],
    'should report native constraint failures with dialect, code, SQL, and cause',
    async () => {
      await adapter.withDatabase([ContractRecords], async ({ db }) => {
        await db.migrate().execute()
        const secret = 'secret-bound-value'
        await db.insert(ContractRecords).values({ label: secret }).execute()

        const write = await db
          .insert(ContractRecords)
          .values({ label: secret })
          .execute()
          .catch((cause: unknown) => cause)

        assertContextualDriverFailure(write, adapter, secret)

        const transaction = await db
          .transaction(async (trx) => {
            await trx.insert(ContractRecords).values({ label: secret }).execute()
          })
          .catch((cause: unknown) => cause)

        expect(transaction).toMatchObject({
          _tag: 'DriverError',
          dialect: adapter.dialectId,
          code: (write as DriverError).code,
          kind: 'uniqueViolation',
          retryable: false,
        })

        expect((transaction as DriverError).sql).not.toContain(secret)
      })
    },
  )
}

type ConstraintDb = Db<readonly [typeof ContractParents, typeof ContractFailures]>

type ConstraintCase = Readonly<{
  scenario: string
  kind: DriverError['kind']
  operation: 'insert into' | 'upsert into' | 'update' | 'delete from'
  relation: 'contract_failures' | 'contract_parents'
  execute(): Promise<unknown>
}>

/** Creates stricter physical constraints than the authored columns can express. */
async function prepareConstraintFixture(
  db: ConstraintDb,
  nativeSql: (sql: string) => Promise<void>,
): Promise<void> {
  await nativeSql(`
    create table contract_parents (id integer primary key);
    create table contract_failures (
      id integer primary key,
      value text not null check (length(value) > 1),
      owner integer not null references contract_parents(id),
      unique(value)
    );
  `)

  await db.insert(ContractParents).values({ id: 1 }).execute()

  await db
    .insert(ContractFailures)
    .values([
      { id: 1, value: 'first', owner: 1 },
      { id: 2, value: 'second', owner: 1 },
    ])
    .execute()
}

/** Exercises each portable constraint kind using native insert failures. */
function insertConstraintCases(db: ConstraintDb): readonly ConstraintCase[] {
  return [
    {
      scenario: 'insert unique',
      kind: 'uniqueViolation',
      operation: 'insert into',
      relation: 'contract_failures',
      execute: () =>
        db
          .insert(ContractFailures)
          .values({ id: 3, value: 'second', owner: 1 })
          .execute(),
    },
    {
      scenario: 'insert foreign key',
      kind: 'foreignKeyViolation',
      operation: 'insert into',
      relation: 'contract_failures',
      execute: () =>
        db
          .insert(ContractFailures)
          .values({ id: 3, value: 'third', owner: 999 })
          .execute(),
    },
    {
      scenario: 'insert not null',
      kind: 'notNullViolation',
      operation: 'insert into',
      relation: 'contract_failures',
      execute: () =>
        db.insert(ContractFailures).values({ id: 3, value: null, owner: 1 }).execute(),
    },
    {
      scenario: 'insert check',
      kind: 'checkViolation',
      operation: 'insert into',
      relation: 'contract_failures',
      execute: () =>
        db.insert(ContractFailures).values({ id: 3, value: 'x', owner: 1 }).execute(),
    },
  ]
}

/** Exercises the common failure boundary after update, delete, and upsert execution. */
function mutationConstraintCases(db: ConstraintDb): readonly ConstraintCase[] {
  return [
    {
      scenario: 'update unique',
      kind: 'uniqueViolation',
      operation: 'update',
      relation: 'contract_failures',
      execute: () =>
        db
          .update(ContractFailures)
          .set({ value: 'second' })
          .where(ContractFailures.id, 'eq', 1)
          .execute(),
    },
    {
      scenario: 'delete foreign key',
      kind: 'foreignKeyViolation',
      operation: 'delete from',
      relation: 'contract_parents',
      execute: () =>
        db.delete(ContractParents).where(ContractParents.id, 'eq', 1).execute(),
    },
    {
      scenario: 'upsert unique',
      kind: 'uniqueViolation',
      operation: 'upsert into',
      relation: 'contract_failures',
      execute: () =>
        db
          .insert(ContractFailures)
          .values({ id: 1, value: 'second', owner: 1 })
          .onConflict([ContractFailures.id])
          .doUpdate({ value: excluded(ContractFailures.value) })
          .execute(),
    },
  ]
}

/** Verifies identical logical classifications from both real database engines. */
async function assertConstraintFailures(
  db: ConstraintDb,
  nativeSql: (sql: string) => Promise<void>,
  dialectId: string,
): Promise<void> {
  await prepareConstraintFixture(db, nativeSql)

  for (const { scenario, kind, operation, relation, execute } of [
    ...insertConstraintCases(db),
    ...mutationConstraintCases(db),
  ]) {
    const failure = await execute().catch((cause: unknown) => cause)
    expect(failure, scenario).toBeInstanceOf(DriverError)

    expect(failure, scenario).toMatchObject({
      dialect: dialectId,
      kind,
      retryable: false,
    })

    expect((failure as DriverError).cause, scenario).toBeInstanceOf(Error)
    expect((failure as DriverError).message, scenario).toContain(operation)
    expect((failure as DriverError).message, scenario).toContain(relation)
    expect(JSON.stringify(failure), scenario).toContain('"_tag":"DriverError"')
  }
}

/** Exercises native constraints through the same public write paths on each member. */
function registerConstraintDriverErrorIntegration(
  adapter: DialectIntegrationAdapter,
): void {
  registerDialectIntegrationScenario(
    adapter,
    ['query'],
    'should classify real constraint failures across write operations',
    async () => {
      await adapter.withDatabase(
        [ContractParents, ContractFailures],
        async ({ db, nativeSql }) =>
          assertConstraintFailures(db, nativeSql, adapter.dialectId),
      )
    },
  )
}

/** Verifies a row query failure before the relation exists in the database. */
function registerQueryDriverErrorIntegration(adapter: DialectIntegrationAdapter): void {
  registerDialectIntegrationScenario(
    adapter,
    ['query'],
    'should report missing-relation queries as parameter-free driver errors',
    async () => {
      await adapter.withDatabase([ContractRecords], async ({ db }) => {
        const secret = 'secret-bound-value'
        const error = await db
          .from(ContractRecords)
          .where(ContractRecords.label, 'eq', secret)
          .execute()
          .catch((cause: unknown) => cause)

        expect(error).toBeInstanceOf(DriverError)

        expect(error).toMatchObject({
          _tag: 'DriverError',
          dialect: adapter.dialectId,
          kind: 'unknown',
          retryable: false,
        })

        expect(typeof (error as DriverError).code).toBe('string')
        expect((error as DriverError).sql).not.toContain(secret)
        expect((error as DriverError).cause).toBeInstanceOf(Error)
        expect(error).not.toHaveProperty('params')
        expect((error as DriverError).message).toContain('select from')
        expect((error as DriverError).message).toContain('contract_records')
        expect((error as DriverError).message).not.toContain(secret)

        expect(JSON.parse(JSON.stringify(error))).toMatchObject({
          cause: {
            message: expect.any(String) as string,
            code: (error as DriverError).code,
          },
        })
      })
    },
  )
}

/** Verifies inserted, updated, and skipped conflict outcomes on an existing fixture. */
async function assertUpsertCounts(
  db: Db<readonly [typeof ContractRecords]>,
): Promise<void> {
  const records = ContractRecords
  await expect(
    db
      .insert(records)
      .values({ label: 'four' })
      .returningNone()
      .onConflict([records.label])
      .doUpdate({ active: true })
      .execute(),
  ).resolves.toEqual({ rowCount: 1 })

  await expect(
    db
      .insert(records)
      .values({ label: 'four' })
      .onConflict([records.label])
      .doUpdate({ active: false })
      .returningNone()
      .execute(),
  ).resolves.toEqual({ rowCount: 1 })

  await expect(
    db
      .insert(records)
      .values({ label: 'four' })
      .onConflict([records.label])
      .doNothing()
      .returningNone()
      .execute(),
  ).resolves.toEqual({ rowCount: 0 })
}

/** Exercises independently known single, batch, no-match, and conflict counts. */
async function assertRootWriteCounts(
  db: Db<readonly [typeof ContractRecords]>,
): Promise<void> {
  const records = ContractRecords
  await expect(
    db.insert(records).values({ label: 'one' }).returningNone().execute(),
  ).resolves.toEqual({ rowCount: 1 })

  await expect(
    db
      .insert(records)
      .values([{ label: 'two' }, { label: 'three' }])
      .returningNone()
      .execute(),
  ).resolves.toEqual({ rowCount: 2 })

  await expect(
    db
      .update(records)
      .set({ active: false })
      .where({ label: 'absent' })
      .returningNone()
      .execute(),
  ).resolves.toEqual({ rowCount: 0 })

  const deactivate = db.update(records).set({ active: false }).all().returningNone()

  await expect(deactivate.execute(), 'changed rows').resolves.toEqual({ rowCount: 3 })

  await expect(deactivate.execute(), 'unchanged matched rows').resolves.toEqual({
    rowCount: 3,
  })

  await assertUpsertCounts(db)

  await expect(
    db.delete(records).where({ label: 'absent' }).returningNone().execute(),
  ).resolves.toEqual({ rowCount: 0 })

  await expect(db.delete(records).all().returningNone().execute()).resolves.toEqual({
    rowCount: 4,
  })

  await expect(db.from(records).execute()).resolves.toEqual([])
}

/** Checks that each transaction scope reports both inserted rows. */
async function assertTwoRowInsert(
  db: Db<readonly [typeof ContractRecords]>,
): Promise<void> {
  await expect(
    db
      .insert(ContractRecords)
      .values([{ label: 'one' }, { label: 'two' }])
      .returningNone()
      .execute(),
  ).resolves.toEqual({ rowCount: 2 })
}

/** Checks the transaction's affected count against the rows visible after commit. */
async function assertTransactionWriteCount(
  db: Db<readonly [typeof ContractRecords]>,
): Promise<void> {
  await db.transaction(assertTwoRowInsert)

  await expect(
    db.from(ContractRecords).orderBy(ContractRecords.label).execute(),
  ).resolves.toMatchObject([{ label: 'one' }, { label: 'two' }])
}

/** Checks that rolling back a counted write leaves the parent free to commit. */
async function assertSavepointWriteCount(
  db: Db<readonly [typeof ContractRecords]>,
): Promise<void> {
  const rollback = new Error('rollback requested')
  await db.transaction(async (trx) => {
    await expect(
      trx.transaction(async (nested) => {
        await assertTwoRowInsert(nested)
        throw rollback
      }),
    ).rejects.toBe(rollback)

    await expect(
      trx.insert(ContractRecords).values({ label: 'parent' }).returningNone().execute(),
    ).resolves.toEqual({ rowCount: 1 })
  })

  await expect(db.from(ContractRecords).execute()).resolves.toMatchObject([
    { label: 'parent' },
  ])
}

/** Registers native count semantics and the two transaction boundaries separately. */
function registerWriteCountIntegration(adapter: DialectIntegrationAdapter) {
  for (const [scope, assertCounts] of [
    ['root', assertRootWriteCounts],
    ['transaction', assertTransactionWriteCount],
    ['nested transaction', assertSavepointWriteCount],
  ] as const) {
    registerDialectIntegrationScenario(
      adapter,
      scope === 'root' ? ['query', 'migration'] : ['query', 'migration', 'transaction'],
      `should return affected-row counts in a ${scope} scope`,
      async () => {
        await adapter.withDatabase([ContractRecords], async ({ db }) => {
          await db.migrate().execute()

          await assertCounts(db)
        })
      },
    )
  }
}

/** Registers shared insert conflict behavior for PostgreSQL and SQLite. */
function registerUpsertIntegration(adapter: DialectIntegrationAdapter) {
  registerDialectIntegrationScenario(
    adapter,
    ['query', 'migration'],
    'should round-trip insert conflict actions, composite targets, bulk rows, and returning',
    async () => {
      await adapter.withDatabase(
        [ContractRecords, ContractScopedRecords],
        async ({ db }) => {
          const scoped = ContractScopedRecords

          await db.migrate().execute()
          await db.insert(ContractRecords).values({ label: 'stable' }).execute()

          const conflict = db
            .insert(ContractRecords)
            .values({ label: 'stable', active: false })
            .onConflict([ContractRecords.label])

          expect(await conflict.doNothing().execute()).toEqual([])

          const updated = await conflict
            .doUpdate({ active: excluded(ContractRecords.active) })
            .returning([ContractRecords.label, ContractRecords.active])
            .executeTakeFirstOrThrow()

          expect(updated).toEqual({ label: 'stable', active: false })

          await db
            .insert(scoped)
            .values({ scope: 'a', key: 'one', value: 'original' })
            .execute()

          await db
            .insert(scoped)
            .values([
              { scope: 'a', key: 'one', value: 'updated' },
              { scope: 'a', key: 'two', value: 'second' },
            ])
            .onConflict([scoped.scope, scoped.key])
            .doUpdate({ value: excluded(scoped.value) })
            .execute()

          expect(
            await db
              .from(scoped)
              .select([scoped.scope, scoped.key, scoped.value])
              .orderBy(scoped.key)
              .execute(),
          ).toEqual([
            { scope: 'a', key: 'one', value: 'updated' },
            { scope: 'a', key: 'two', value: 'second' },
          ])
        },
      )
    },
  )
}

/**
 * Registers the scenario that connects and closes idempotently.
 *
 * @param adapter - Adapter supplying the dialect behavior exercised by shared contract
 *   scenarios.
 */
function registerLifecycleIntegration(adapter: DialectIntegrationAdapter) {
  beforeAll(() => adapter.readiness())

  registerDialectIntegrationScenario(
    adapter,
    ['lifecycle'],
    'should connect and close idempotently',
    async () => {
      await adapter.withDatabase([ContractRecords], async ({ db }) => {
        await expect(db.ping()).resolves.toBeUndefined()
        await db.close()
        await expect(db.close()).resolves.toBeUndefined()
      })
    },
  )
}

/** Checks native predicate encoding for all temporal representations. */
async function assertTemporalPredicates(db: TemporalDb): Promise<void> {
  for (const predicate of [
    { minuteTime: '03:04' },
    { secondTime: '03:04:05' },
    { minuteLocal: '2026-01-02T03:04' },
    { secondLocal: '2026-01-02T03:04:05' },
    { instant: '2026-01-02T03:04:05.123456Z' },
    { asDate: new Date('2026-01-02T03:04:05.123Z') },
    { convertedDate: new Date('2026-01-02T03:04:05.123Z') },
  ]) {
    const selected = await db.from(ContractTemporal).where(predicate).execute()
    expect(selected).toHaveLength(1)
    expect(selected[0]?.id).toBe('0042-01-02')
  }
}

/** Checks both returning and selected values after temporal insertion. */
async function assertTemporalInsert(db: TemporalDb): Promise<void> {
  const input = {
    id: '0042-01-02',
    minuteTime: '03:04',
    secondTime: '03:04:05',
    minuteLocal: '2026-01-02T03:04',
    secondLocal: '2026-01-02T03:04:05',
    instant: '2026-01-02T03:04:05.123456Z',
    nullableInstant: null,
    asDate: new Date('2026-01-02T03:04:05.123Z'),
    convertedDate: '2026-01-02T03:04:05.123Z',
  }

  const inserted = await db
    .insert(ContractTemporal)
    .values(input)
    .executeTakeFirstOrThrow()

  expect(inserted).toMatchObject({
    id: input.id,
    minuteTime: input.minuteTime,
    secondTime: input.secondTime,
    minuteLocal: input.minuteLocal,
    secondLocal: input.secondLocal,
    nullableInstant: null,
    asDate: input.asDate,
    convertedDate: new Date(input.convertedDate),
  })

  expect(safeParse(pipe(string(), isoTimestamp()), inserted.instant).success).toBe(true)
  expect(new Date(inserted.instant).getTime()).toBe(new Date(input.instant).getTime())
  expect(inserted.instant).toMatch(/\.123456(?:Z|[+-]\d{2}:\d{2})$/)

  const selected = await db
    .from(ContractTemporal)
    .where({ id: input.id })
    .executeTakeFirstOrThrow()

  expect(selected).toEqual(inserted)
  await assertTemporalPredicates(db)
}

/** Checks the updated logical values without requiring a particular session offset. */
function assertTemporalUpdateResult(updated: InferSelect<typeof ContractTemporal>): void {
  expect(updated).toMatchObject({
    id: '0042-01-03',
    minuteTime: '04:05',
    secondTime: '04:05:06',
    minuteLocal: '2026-01-03T04:05',
    secondLocal: '2026-01-03T04:05:06',
    asDate: new Date('2026-01-03T04:05:06.789Z'),
    convertedDate: new Date('2026-01-03T04:05:06.789Z'),
  })

  expect(safeParse(pipe(string(), isoTimestamp()), updated.instant).success).toBe(true)

  expect(new Date(updated.instant).getTime()).toBe(
    new Date('2026-01-02T03:04:06.654321+05:30').getTime(),
  )

  expect(updated.instant).toMatch(/\.654321(?:Z|[+-]\d{2}:\d{2})$/)

  expect(safeParse(pipe(string(), isoTimestamp()), updated.nullableInstant).success).toBe(
    true,
  )

  expect(new Date(updated.nullableInstant!).getTime()).toBe(
    new Date('2026-01-03T04:05:06Z').getTime(),
  )
}

/** Checks update returning against a later selected row. */
async function assertTemporalUpdate(db: TemporalDb): Promise<string> {
  const updated = await db
    .update(ContractTemporal)
    .set({
      id: '0042-01-03',
      minuteTime: '04:05',
      secondTime: '04:05:06',
      minuteLocal: '2026-01-03T04:05',
      secondLocal: '2026-01-03T04:05:06',
      instant: '2026-01-02T03:04:06.654321+05:30',
      nullableInstant: '2026-01-03T04:05:06Z',
      asDate: new Date('2026-01-03T04:05:06.789Z'),
      convertedDate: '2026-01-03T04:05:06.789Z',
    })
    .where({ id: '0042-01-02' })
    .executeTakeFirstOrThrow()

  assertTemporalUpdateResult(updated)

  const selected = await db
    .from(ContractTemporal)
    .where({ id: updated.id })
    .executeTakeFirstOrThrow()

  expect(selected).toEqual(updated)
  return updated.id
}

/** Checks that temporal primary keys retain their string reference representation. */
async function assertTemporalReference(
  db: TemporalDb,
  temporalId: string,
): Promise<void> {
  const referenceRow = { id: 'child', temporalId }

  expect(
    await db.insert(ContractTemporalReference).values(referenceRow).execute(),
  ).toEqual([referenceRow])

  expect(
    await db.from(ContractTemporalReference).where({ id: 'child' }).execute(),
  ).toEqual([referenceRow])
}

/** Exercises the shared temporal result contract on both native engines. */
function registerTemporalIntegration(adapter: DialectIntegrationAdapter): void {
  registerDialectIntegrationScenario(
    adapter,
    ['query', 'migration', 'convergence'],
    'should round-trip ISO strings and Dates through temporal storage',
    async () => {
      await adapter.withDatabase(
        CONTRACT_TEMPORAL_TABLES,
        async ({ db, readColumnTypes }) => {
          await db.migrate().execute()
          await expect(db.migrate().plan()).resolves.toEqual({ steps: [] })

          expect(await readColumnTypes('contract_temporal')).toEqual(
            adapter.dialectId === 'postgresql'
              ? {
                  id: 'date',
                  minuteTime: 'time without time zone',
                  secondTime: 'time without time zone',
                  minuteLocal: 'timestamp without time zone',
                  secondLocal: 'timestamp without time zone',
                  instant: 'timestamp with time zone',
                  nullableInstant: 'timestamp with time zone',
                  asDate: 'timestamp with time zone',
                  convertedDate: 'timestamp with time zone',
                }
              : {
                  id: 'TEXT',
                  minuteTime: 'TEXT',
                  secondTime: 'TEXT',
                  minuteLocal: 'TEXT',
                  secondLocal: 'TEXT',
                  instant: 'TEXT',
                  nullableInstant: 'VARCHAR(40)',
                  asDate: 'DATETIME',
                  convertedDate: 'DATETIME',
                },
          )

          await assertTemporalInsert(db)
          const updatedId = await assertTemporalUpdate(db)
          await assertTemporalReference(db, updatedId)
        },
      )
    },
  )
}

/** Checks each distinct scalar/structured mapping in native predicate parameters. */
async function assertKnownOutputPredicates(
  db: Db<readonly [typeof ContractKnownOutputs]>,
): Promise<void> {
  for (const predicate of [
    { numeric: 1.5 },
    { truthy: true },
    { parsed: false },
    { rendered: '42' },
    { recovered: 4 },
    { payload: { count: 7 } },
    { list: [1, 2] },
    { pair: ['first', 3] as [string, number] },
    { dictionary: { enabled: true } },
  ]) {
    expect(await db.from(ContractKnownOutputs).where(predicate).execute()).toEqual([
      knownOutputRow,
    ])
  }
}

/** Checks update returning and independently expected selected output. */
async function assertKnownOutputUpdate(
  db: Db<readonly [typeof ContractKnownOutputs]>,
): Promise<void> {
  const input: KnownOutputInput = {
    id: 'one',
    numeric: '2.5',
    truthy: '',
    parsed: 'true',
    rendered: 43,
    recovered: 'three',
    payload: '{"count":8}',
    list: [3],
    pair: ['next', 4],
    dictionary: { enabled: false },
  }

  const output: KnownOutputRow = {
    id: 'one',
    numeric: 2.5,
    truthy: false,
    parsed: true,
    rendered: '43',
    recovered: 5,
    payload: { count: 8 },
    list: [3],
    pair: ['next', 4],
    dictionary: { enabled: false },
  }

  expect(
    await db.update(ContractKnownOutputs).set(input).where({ id: 'one' }).execute(),
  ).toEqual([output])

  expect(await db.from(ContractKnownOutputs).where({ numeric: 2.5 }).execute()).toEqual([
    output,
  ])
}

/** Proves known output mappings without repeating their input transformations on reads. */
function registerKnownOutputIntegration(adapter: DialectIntegrationAdapter): void {
  registerDialectIntegrationScenario(
    adapter,
    ['query', 'migration', 'convergence'],
    'should preserve known transforms and JSON collections through CRUD and catalog storage',
    async () => {
      await adapter.withDatabase(
        [ContractKnownOutputs],
        async ({ db, readColumnTypes }) => {
          await db.migrate().execute()
          await expect(db.migrate().plan()).resolves.toEqual({ steps: [] })

          expect(await readColumnTypes('contract_known_outputs')).toEqual(
            adapter.dialectId === 'postgresql'
              ? {
                  id: 'text',
                  numeric: 'double precision',
                  truthy: 'boolean',
                  parsed: 'boolean',
                  rendered: 'text',
                  recovered: 'double precision',
                  payload: 'jsonb',
                  list: 'jsonb',
                  pair: 'jsonb',
                  dictionary: 'jsonb',
                }
              : {
                  id: 'TEXT',
                  numeric: 'REAL',
                  truthy: 'BOOLEAN',
                  parsed: 'BOOLEAN',
                  rendered: 'TEXT',
                  recovered: 'REAL',
                  payload: 'JSON',
                  list: 'JSON',
                  pair: 'JSON',
                  dictionary: 'JSON',
                },
          )

          expect(
            await db.insert(ContractKnownOutputs).values(knownOutputInput).execute(),
          ).toEqual([knownOutputRow])

          await assertKnownOutputPredicates(db)
          await assertKnownOutputUpdate(db)
        },
      )
    },
  )
}

/** Checks insert, returning, selection, default, and inherited reference mapping. */
async function assertCompositeInsert(db: CompositeDb): Promise<void> {
  const inserted = await db
    .insert(ContractComposite)
    .values({
      id: 'one',
      value: null,
      integerValue: 2,
      realValue: 1.25,
      bigValue: 42n,
      when: new Date('2026-01-02T03:04:05.000Z'),
      merged: { name: 'first', age: 1 },
      payload: { kind: 'text', text: 'first' },
    })
    .executeTakeFirstOrThrow()

  expect(inserted).toEqual({
    id: 'one',
    value: null,
    integerValue: 2,
    realValue: 1.25,
    bigValue: 42n,
    when: new Date('2026-01-02T03:04:05.000Z'),
    merged: { name: 'first', age: 1 },
    defaulted: 'fallback',
    payload: { kind: 'text', text: 'first' },
  })

  await expect(
    db.from(ContractComposite).where({ id: 'one' }).execute(),
  ).resolves.toEqual([inserted])

  await expect(
    db.insert(ContractCompositeRef).values({ id: 'child', compositeId: 'one' }).execute(),
  ).resolves.toEqual([{ id: 'child', compositeId: 'one' }])
}

/** Checks update returning and selected composite outputs after native storage. */
async function assertCompositeUpdate(db: CompositeDb): Promise<void> {
  const updated = await db
    .update(ContractComposite)
    .set({
      value: 'second',
      integerValue: 3,
      realValue: 2.5,
      bigValue: 43n,
      when: new Date('2026-01-03T04:05:06.000Z'),
      merged: { name: 'second', age: 2 },
      payload: { kind: 'count', count: 2 },
    })
    .where({ id: 'one' })
    .executeTakeFirstOrThrow()

  expect(updated).toEqual({
    id: 'one',
    value: 'second',
    integerValue: 3,
    realValue: 2.5,
    bigValue: 43n,
    when: new Date('2026-01-03T04:05:06.000Z'),
    merged: { name: 'second', age: 2 },
    defaulted: 'fallback',
    payload: { kind: 'count', count: 2 },
  })

  await expect(
    db.from(ContractComposite).where({ id: 'one' }).execute(),
  ).resolves.toEqual([updated])

  await expect(
    db.from(ContractCompositeRef).where({ id: 'child' }).execute(),
  ).resolves.toEqual([{ id: 'child', compositeId: 'one' }])

  for (const predicate of [
    { integerValue: 3 },
    { realValue: 2.5 },
    { bigValue: 43n },
    { when: new Date('2026-01-03T04:05:06.000Z') },
    { merged: { name: 'second', age: 2 } },
    { payload: { kind: 'count' as const, count: 2 } },
  ])
    expect(await db.from(ContractComposite).where(predicate).execute()).toEqual([updated])
}

/** Checks the final structured output through native JSON storage and reads. */
function registerRecoveredJsonCompositeIntegration(
  adapter: DialectIntegrationAdapter,
): void {
  registerDialectIntegrationScenario(
    adapter,
    ['query', 'migration', 'convergence'],
    'should round-trip a recovered JSON composite through CRUD',
    async () => {
      await adapter.withDatabase(
        [ContractRecoveredJsonComposite],
        async ({ db, readColumnTypes }) => {
          await db.migrate().execute()
          await expect(db.migrate().plan()).resolves.toEqual({ steps: [] })

          expect(await readColumnTypes('contract_recovered_json_composite')).toEqual(
            adapter.dialectId === 'postgresql'
              ? { id: 'text', value: 'jsonb' }
              : { id: 'TEXT', value: 'JSON' },
          )

          const first = {
            id: 'one',
            value: { at: new Date('2026-01-01T00:00:00.000Z'), label: 'first' },
          }

          const inserted = await db
            .insert(ContractRecoveredJsonComposite)
            .values(first)
            .executeTakeFirstOrThrow()

          expect(inserted).toEqual({
            id: 'one',
            value: { at: first.value.at.toString(), label: 'first' },
          })

          await expect(
            db.from(ContractRecoveredJsonComposite).execute(),
          ).resolves.toEqual([inserted])

          const next = { at: new Date('2026-01-02T00:00:00.000Z'), label: 'second' }
          const returned = await db
            .update(ContractRecoveredJsonComposite)
            .set({ value: next })
            .where({ id: 'one' })
            .returning([ContractRecoveredJsonComposite.value])
            .executeTakeFirstOrThrow()

          expect(returned).toEqual({ value: { at: next.at.toString(), label: 'second' } })

          await expect(
            db.from(ContractRecoveredJsonComposite).execute(),
          ).resolves.toEqual([{ id: 'one', value: returned.value }])
        },
      )
    },
  )
}

/** Verifies nullable storage from a defaulted branch through native insert and selection. */
function registerCompositeNullableDefaultIntegration(
  adapter: DialectIntegrationAdapter,
): void {
  registerDialectIntegrationScenario(
    adapter,
    ['query', 'migration', 'convergence'],
    'should retain SQL nullability for a defaulted composite branch',
    async () => {
      await adapter.withDatabase(
        [ContractCompositeNullableDefaultRoot, ContractCompositeNullableDefault],
        async ({ db }) => {
          await db.migrate().execute()
          await expect(db.migrate().plan()).resolves.toEqual({ steps: [] })

          await db
            .insert(ContractCompositeNullableDefaultRoot)
            .values({ id: 'default-null' })
            .execute()

          const inserted = await db
            .insert(ContractCompositeNullableDefault)
            .values({ id: 'default-null' })
            .executeTakeFirstOrThrow()

          expect(inserted).toEqual({ id: 'default-null', value: null })

          await expect(
            db
              .from(ContractCompositeNullableDefault)
              .where({ id: 'default-null' })
              .execute(),
          ).resolves.toEqual([inserted])

          const joined = await db
            .from(ContractCompositeNullableDefaultRoot)
            .innerJoin(
              ContractCompositeNullableDefault,
              eq(
                ContractCompositeNullableDefaultRoot.id,
                ContractCompositeNullableDefault.id,
              ),
            )
            .select([ContractCompositeNullableDefault.value])
            .executeTakeFirstOrThrow()

          expectTypeOf(joined.value).toEqualTypeOf<string | null>()
          expect(joined).toEqual({ value: null })

          await expect(db.migrate().plan()).resolves.toEqual({ steps: [] })
        },
      )
    },
  )
}

function registerCompositeIntegration(adapter: DialectIntegrationAdapter): void {
  registerDialectIntegrationScenario(
    adapter,
    ['query', 'migration', 'convergence'],
    'should round-trip nullable unions and JSON variants through CRUD',
    async () => {
      await adapter.withDatabase(
        CONTRACT_COMPOSITE_TABLES,
        async ({ db, readColumnTypes }) => {
          await db.migrate().execute()
          await expect(db.migrate().plan()).resolves.toEqual({ steps: [] })

          expect(await readColumnTypes('contract_composite')).toEqual(
            adapter.dialectId === 'postgresql'
              ? {
                  id: 'text',
                  value: 'character varying',
                  integerValue: 'integer',
                  realValue: 'double precision',
                  bigValue: 'numeric',
                  when: 'timestamp with time zone',
                  merged: 'jsonb',
                  defaulted: 'text',
                  payload: 'jsonb',
                }
              : {
                  id: 'TEXT',
                  value: 'TEXT',
                  integerValue: 'INTEGER',
                  realValue: 'REAL',
                  bigValue: 'BIGINT',
                  when: 'DATETIME',
                  merged: 'JSON',
                  defaulted: 'TEXT',
                  payload: 'JSON',
                },
          )

          await assertCompositeInsert(db)
          await assertCompositeUpdate(db)
        },
      )
    },
  )

  registerCompositeNullableDefaultIntegration(adapter)
}

/** Checks native insert returning and selection after null inputs are consumed. */
async function assertTransformedNullInsert(
  db: Db<readonly [typeof ContractTransformedNull]>,
): Promise<void> {
  expect(
    await db
      .insert(ContractTransformedNull)
      .values({
        id: 'insert-null',
        convertedNumber: null,
        convertedString: null,
        convertedNullish: null,
        convertedUnion: null,
        ordinaryNullable: null,
      })
      .executeTakeFirstOrThrow(),
  ).toEqual(convertedNullOutput)

  expect(
    await db.from(ContractTransformedNull).where({ id: 'insert-null' }).execute(),
  ).toEqual([convertedNullOutput])
}

/** Checks non-null insert values and update returning and selection for null inputs. */
async function assertTransformedNullUpdate(
  db: Db<readonly [typeof ContractTransformedNull]>,
): Promise<void> {
  expect(
    await db
      .insert(ContractTransformedNull)
      .values({
        id: 'update-null',
        convertedNumber: '7',
        convertedString: 'before',
        convertedNullish: 'before',
        convertedUnion: 'before',
        ordinaryNullable: 'before',
      })
      .executeTakeFirstOrThrow(),
  ).toEqual({
    id: 'update-null',
    convertedNumber: 7,
    convertedString: 'before',
    convertedNullish: 'before',
    convertedUnion: 'before',
    ordinaryNullable: 'before',
  })

  const updated = { ...convertedNullOutput, id: 'update-null' }
  expect(
    await db
      .update(ContractTransformedNull)
      .set({
        convertedNumber: null,
        convertedString: null,
        convertedNullish: null,
        convertedUnion: null,
        ordinaryNullable: null,
      })
      .where({ id: 'update-null' })
      .executeTakeFirstOrThrow(),
  ).toEqual(updated)

  expect(
    await db.from(ContractTransformedNull).where({ id: 'update-null' }).execute(),
  ).toEqual([updated])
}

/** Exercises transformed null inputs and stored nullability on both native engines. */
function registerTransformedNullIntegration(adapter: DialectIntegrationAdapter): void {
  registerDialectIntegrationScenario(
    adapter,
    ['query', 'migration', 'convergence'],
    'should store converted null inputs as non-null values',
    async () => {
      await adapter.withDatabase([ContractTransformedNull], async ({ db }) => {
        await db.migrate().execute()
        await expect(db.migrate().plan()).resolves.toEqual({ steps: [] })
        await assertTransformedNullInsert(db)
        await assertTransformedNullUpdate(db)
      })
    },
  )
}

/** Checks null and number insert results and stored values from string inputs. */
async function assertNullableOutputInsert(
  db: Db<readonly [typeof ContractNullableOutput]>,
): Promise<void> {
  expect(
    await db
      .insert(ContractNullableOutput)
      .values({ id: 'null', value: 'null' })
      .executeTakeFirstOrThrow(),
  ).toEqual({ id: 'null', value: null })

  expect(await db.from(ContractNullableOutput).where({ id: 'null' }).execute()).toEqual([
    { id: 'null', value: null },
  ])

  expect(
    await db
      .insert(ContractNullableOutput)
      .values({ id: 'number', value: '7.5' })
      .returning([ContractNullableOutput.value])
      .executeTakeFirstOrThrow(),
  ).toEqual({ value: 7.5 })

  expect(
    await db
      .from(ContractNullableOutput)
      .select([ContractNullableOutput.value])
      .where({ id: 'number' })
      .execute(),
  ).toEqual([{ value: 7.5 }])
}

/** Checks updates in both directions between stored null and number values. */
async function assertNullableOutputUpdate(
  db: Db<readonly [typeof ContractNullableOutput]>,
): Promise<void> {
  expect(
    await db
      .update(ContractNullableOutput)
      .set({ value: 'null' })
      .where({ id: 'number' })
      .returning([ContractNullableOutput.value])
      .executeTakeFirstOrThrow(),
  ).toEqual({ value: null })

  expect(
    await db
      .from(ContractNullableOutput)
      .select([ContractNullableOutput.value])
      .where({ id: 'number' })
      .execute(),
  ).toEqual([{ value: null }])

  expect(
    await db
      .update(ContractNullableOutput)
      .set({ value: '9.5' })
      .where({ id: 'null' })
      .executeTakeFirstOrThrow(),
  ).toEqual({ id: 'null', value: 9.5 })

  expect(await db.from(ContractNullableOutput).where({ id: 'null' }).execute()).toEqual([
    { id: 'null', value: 9.5 },
  ])
}

/** Checks that rejected direct null inputs leave all stored rows unchanged. */
async function assertNullableOutputRejectedWrites(
  db: Db<readonly [typeof ContractNullableOutput]>,
): Promise<void> {
  expect(() =>
    db
      .insert(ContractNullableOutput)
      .values({ id: 'invalid', value: null as never })
      .compile(),
  ).toThrow(ValidationError)

  expect(
    await db.from(ContractNullableOutput).orderBy(ContractNullableOutput.id).execute(),
  ).toEqual([
    { id: 'null', value: 9.5 },
    { id: 'number', value: null },
  ])

  expect(() =>
    db
      .update(ContractNullableOutput)
      .set({ value: null as never })
      .where({ id: 'null' })
      .compile(),
  ).toThrow(ValidationError)

  expect(
    await db.from(ContractNullableOutput).orderBy(ContractNullableOutput.id).execute(),
  ).toEqual([
    { id: 'null', value: 9.5 },
    { id: 'number', value: null },
  ])
}

/** Exercises nullable transformed outputs without accepting direct null write inputs. */
function registerNullableOutputIntegration(adapter: DialectIntegrationAdapter): void {
  registerDialectIntegrationScenario(
    adapter,
    ['query', 'migration', 'convergence'],
    'should round-trip nullable number outputs from string write inputs',
    async () => {
      await adapter.withDatabase([ContractNullableOutput], async ({ db }) => {
        await db.migrate().execute()
        await expect(db.migrate().plan()).resolves.toEqual({ steps: [] })

        await assertNullableOutputInsert(db)
        await assertNullableOutputUpdate(db)
        await assertNullableOutputRejectedWrites(db)
      })
    },
  )
}

/** Exercises paired JSON column mappings for output outside JSON's native values. */
function registerMappedJsonCompositeIntegration(
  adapter: DialectIntegrationAdapter,
): void {
  registerDialectIntegrationScenario(
    adapter,
    ['query', 'migration', 'convergence'],
    'should round-trip nested Date output with paired JSON column mappings',
    async () => {
      await adapter.withDatabase([ContractMappedJsonComposite], async ({ db }) => {
        await db.migrate().execute()
        await expect(db.migrate().plan()).resolves.toEqual({ steps: [] })
        const value = { at: new Date('2026-01-01T00:00:00.000Z') }
        await expect(
          db
            .insert(ContractMappedJsonComposite)
            .values({ id: 'one', value })
            .executeTakeFirstOrThrow(),
        ).resolves.toEqual({ id: 'one', value })

        await expect(db.from(ContractMappedJsonComposite).execute()).resolves.toEqual([
          { id: 'one', value },
        ])
      })
    },
  )
}

/** Exercises composite inference, validation, mapping, and native convergence. */
function registerCompositeIntegrations(adapter: DialectIntegrationAdapter): void {
  registerKnownOutputIntegration(adapter)
  registerCompositeIntegration(adapter)
  registerRecoveredJsonCompositeIntegration(adapter)
  registerMappedJsonCompositeIntegration(adapter)
}

async function assertSubqueryDelete(
  db: Db<readonly [typeof ContractRecords]>,
): Promise<void> {
  const inner = alias(ContractRecords, 'inner')

  expect(
    await db
      .from(ContractRecords)
      .select([ContractRecords.label, ContractRecords.active])
      .orderBy(ContractRecords.label)
      .execute(),
  ).toEqual([
    { label: 'a', active: false },
    { label: 'b', active: true },
  ])

  await db
    .delete(ContractRecords)
    .where((b) =>
      b.exists(
        db
          .from(inner)
          .where(
            b.and(eq(inner.active, false), eq(inner.id, b.outer(ContractRecords.id))),
          ),
      ),
    )
    .execute()

  expect(
    await db
      .from(ContractRecords)
      .select([ContractRecords.label, ContractRecords.active])
      .execute(),
  ).toEqual([{ label: 'b', active: true }])
}

async function assertCorrelatedSubqueryReads(
  db: Db<readonly [typeof ContractRecords]>,
): Promise<void> {
  const inner = alias(ContractRecords, 'inner')

  const correlated = db
    .from(inner)
    .where((b) => b.and(eq(inner.id, outer(ContractRecords.id)), eq(inner.label, 'a')))

  expect(
    await db
      .from(ContractRecords)
      .select([ContractRecords.label])
      .where(exists(correlated))
      .execute(),
  ).toEqual([{ label: 'a' }])

  const correlatedLabels = db
    .from(inner)
    .select([inner.label])
    .where(eq(inner.id, outer(ContractRecords.id)))

  expect(
    await db
      .from(ContractRecords)
      .select((b) => [ContractRecords.label, b.as(scalar(correlatedLabels), 'value')])
      .orderBy(ContractRecords.label)
      .execute(),
  ).toEqual([
    { label: 'a', value: 'a' },
    { label: 'b', value: 'b' },
  ])

  // Without the correlation predicate, the inner row projects either outer label.
  expect(
    await db
      .from(ContractRecords)
      .select([ContractRecords.label])
      .where(
        inQuery(
          ContractRecords.label,
          db
            .from(inner)
            .select((b) => [b.as(b.outer(ContractRecords.label), 'label')])
            .where((b) =>
              b.and(eq(inner.id, b.outer(ContractRecords.id)), eq(inner.label, 'a')),
            ),
        ),
      )
      .execute(),
  ).toEqual([{ label: 'a' }])
}

async function assertSubqueryReads(
  db: Db<readonly [typeof ContractRecords]>,
): Promise<void> {
  const inner = alias(ContractRecords, 'inner')
  const one = db.from(inner).select([inner.label]).where(eq(inner.label, 'a'))
  expect(
    await db
      .from(ContractRecords)
      .select((b) => [ContractRecords.label, b.as(scalar(one), 'one')])
      .orderBy(ContractRecords.label)
      .execute(),
  ).toEqual([
    { label: 'a', one: 'a' },
    { label: 'b', one: 'a' },
  ])

  const absent = db.from(inner).select([inner.id]).where(eq(inner.label, 'missing'))
  expect(
    await db
      .from(ContractRecords)
      .select((b) => [b.as(scalar(absent), 'missing')])
      .execute(),
  ).toEqual([{ missing: null }, { missing: null }])

  expect(
    await db
      .from(ContractRecords)
      .select([ContractRecords.label])
      .where(exists(one))
      .orderBy(ContractRecords.label)
      .execute(),
  ).toEqual([{ label: 'a' }, { label: 'b' }])

  expect(
    await db
      .from(ContractRecords)
      .select([ContractRecords.label])
      .where(exists(absent))
      .execute(),
  ).toEqual([])

  await assertCorrelatedSubqueryReads(db)

  const selected = db.from(inner).select([inner.id]).where(eq(inner.label, 'a'))
  expect(
    await db.from(ContractRecords).where(inQuery(ContractRecords.id, selected)).execute(),
  ).toHaveLength(1)

  expect(
    await db
      .from(ContractRecords)
      .where(not(inQuery(ContractRecords.id, selected)))
      .execute(),
  ).toHaveLength(1)
}

const ContractSubqueryValues = defineTable(
  'contract_subquery_values',
  { id: pipe(number(), integer()), value: nullable(pipe(number(), integer())) },
  { primaryKey: 'id' },
)

function registerSubqueryNullIntegration(adapter: DialectIntegrationAdapter): void {
  registerDialectIntegrationScenario(
    adapter,
    ['query', 'migration'],
    'should preserve NULL semantics in scalar comparisons, IN and NOT IN',
    async () => {
      await adapter.withDatabase([ContractSubqueryValues], async ({ db }) => {
        await db.migrate().execute()

        await db
          .insert(ContractSubqueryValues)
          .values([
            { id: 1, value: 1 },
            { id: 2, value: null },
          ])
          .execute()

        const inner = alias(ContractSubqueryValues, 'inner')
        const values = db.from(inner).select([inner.value])
        expect(
          await db
            .from(ContractSubqueryValues)
            .select([ContractSubqueryValues.id])
            .where(inQuery(ContractSubqueryValues.id, values))
            .execute(),
        ).toEqual([{ id: 1 }])

        expect(
          await db
            .from(ContractSubqueryValues)
            .where(not(inQuery(ContractSubqueryValues.id, values)))
            .execute(),
        ).toEqual([])

        const absent = scalar(db.from(inner).select([inner.id]).where(eq(inner.id, 99)))
        expect(
          await db
            .from(ContractSubqueryValues)
            .where(eq(ContractSubqueryValues.id, absent))
            .execute(),
        ).toEqual([])
      })
    },
  )
}

function registerSubqueryIntegration(adapter: DialectIntegrationAdapter): void {
  registerSubqueryNullIntegration(adapter)

  registerDialectIntegrationScenario(
    adapter,
    ['query', 'migration', 'transaction'],
    'should execute scalar, IN and correlated EXISTS through the outer scope',
    async () => {
      await adapter.withDatabase([ContractRecords], async ({ db }) => {
        await db.migrate().execute()

        await db
          .insert(ContractRecords)
          .values([{ label: 'a' }, { label: 'b' }])
          .execute()

        await assertSubqueryReads(db)
        const inner = alias(ContractRecords, 'inner')

        await db.transaction(async (trx) => {
          const ids = trx.from(inner).select([inner.id]).where(eq(inner.label, 'a'))
          expect(
            await trx
              .from(ContractRecords)
              .where(inQuery(ContractRecords.id, ids))
              .execute(),
          ).toHaveLength(1)

          await trx
            .update(ContractRecords)
            .set({ active: false })
            .where((b) => b.inQuery(ContractRecords.id, ids))
            .execute()
        })

        await assertSubqueryDelete(db)
      })
    },
  )
}

function registerCrudIntegration(adapter: DialectIntegrationAdapter) {
  registerSubqueryIntegration(adapter)

  registerTransformedNullIntegration(adapter)
  registerNullableOutputIntegration(adapter)

  registerDialectIntegrationScenario(
    adapter,
    ['query', 'migration'],
    'should round-trip representative CRUD',
    async () => {
      await adapter.withDatabase([ContractRecords], async ({ db }) => {
        await db.migrate().execute()
        const inserted = await db
          .insert(ContractRecords)
          .values({ label: 'shared query' })
          .executeTakeFirstOrThrow()

        expect(inserted).toMatchObject({ label: 'shared query', active: true })

        await expect(
          db.from(ContractRecords).where(ContractRecords.id, 'eq', inserted.id).execute(),
        ).resolves.toEqual([inserted])

        await expect(
          db
            .update(ContractRecords)
            .set({ active: false })
            .where(ContractRecords.id, 'eq', inserted.id)
            .execute(),
        ).resolves.toMatchObject([{ active: false }])

        await expect(
          db.from(ContractRecords).where(ContractRecords.id, 'eq', inserted.id).execute(),
        ).resolves.toMatchObject([{ active: false }])

        await expect(
          db
            .delete(ContractRecords)
            .where(ContractRecords.id, 'eq', inserted.id)
            .execute(),
        ).resolves.toHaveLength(1)

        await expect(
          db.from(ContractRecords).where(ContractRecords.id, 'eq', inserted.id).execute(),
        ).resolves.toEqual([])
      })
    },
  )
}

const ZodUsers = zodTable(
  'zod_users',
  z.object({
    id: z.string(),
    displayName: zodColumn(z.string().trim().min(1), { name: 'display_name' }),
    enabled: z.boolean(),
  }),
  { primaryKey: 'id', indexes: [{ columns: ['displayName'], unique: true }] },
)

const ValibotUsers = defineTable(
  'valibot_users',
  {
    id: string(),
    displayName: pipe(string(), column({ name: 'display_name' })),
    enabled: boolean(),
  },
  { primaryKey: 'id', indexes: [{ columns: ['displayName'], unique: true }] },
)

function zodWriteTable() {
  const calls = { defaults: 0, transforms: 0 }
  const Rows = zodTable(
    'zod_writes',
    {
      id: zodColumn(z.int(), { generation: { kind: 'identity', mode: 'byDefault' } }),
      key: zodColumn(z.string(), { readonly: true }),
      note: z.string().nullable(),
      extra: z.string().nullish(),
      enabled: zodColumn(z.boolean(), {
        databaseDefault: { kind: 'literal', value: true },
      }).optional(),
      count: zodColumn(
        z
          .string()
          .refine((value) => value !== 'bad', { path: ['detail', 1] })
          .transform((value) => {
            calls.transforms++
            return Number(value) + 1
          })
          .pipe(z.int())
          .prefault(() => {
            calls.defaults++
            return '5'
          }),
        { name: 'stored_count' },
      ),
    },
    { primaryKey: 'id' },
  )

  return { Rows, calls }
}

async function assertZodUpdates(
  db: Db<readonly [ReturnType<typeof zodWriteTable>['Rows']]>,
  { Rows, calls }: ReturnType<typeof zodWriteTable>,
  id: number,
) {
  await db.update(Rows).set({ note: 'changed' }).where({ id }).execute()

  await db
    .update(Rows)
    .set({ count: add(Rows.count, 1) })
    .where({ id })
    .execute()

  const r = alias(Rows, 'r')
  await expect(
    db.from(r).where(r.count, 'eq', 7).select([r.count, r.note]).execute(),
  ).resolves.toEqual([{ count: 7, note: 'changed' }])

  expect(calls).toEqual({ defaults: 1, transforms: 1 })
  expect(() => db.update(Rows).set({ count: 'bad' })).toThrow(/count.detail.1/)
  const result = await db
    .update(Rows)
    .set({ count: '12', enabled: false })
    .where({ id })
    .returning([Rows.count, Rows.enabled])
    .execute()

  expectTypeOf(result).toEqualTypeOf<{ count: number; enabled: boolean }[]>()
  expect(result).toEqual([{ count: 13, enabled: false }])
  expect(calls).toEqual({ defaults: 1, transforms: 2 })
  await expect(db.migrate().plan()).resolves.toEqual({ steps: [] })
}

function registerDefaultValuesIntegration(adapter: DialectIntegrationAdapter): void {
  registerDialectIntegrationScenario(
    adapter,
    ['query', 'migration', 'convergence'],
    'should use DEFAULT VALUES for one empty insert row with either provider',
    async () => {
      const Fields = zodTable(
        'default_zod',
        {
          id: zodColumn(z.int(), { generation: { kind: 'identity', mode: 'byDefault' } }),
          enabled: zodColumn(z.boolean(), {
            databaseDefault: { kind: 'literal', value: true },
          }),
        },
        { primaryKey: 'id' },
      )

      const Equivalent = defineTable(
        'default_valibot',
        {
          id: pipe(
            number(),
            integer(),
            column({ generation: { kind: 'identity', mode: 'byDefault' } }),
          ),
          enabled: pipe(
            boolean(),
            column({ databaseDefault: { kind: 'literal', value: true } }),
          ),
        },
        { primaryKey: 'id' },
      )

      await adapter.withDatabase([Fields, Equivalent], async ({ db }) => {
        await db.migrate().execute()

        for (const Target of [Fields, Equivalent]) {
          await expect(
            db.insert(Target).values({}).returningAll().execute(),
          ).resolves.toEqual([{ id: 1, enabled: true }])

          expect(() => db.insert(Target).values([{}, {}]).compile()).toThrow(
            /requires at least one column/,
          )
        }

        await expect(
          db.insert(Fields).values({ enabled: undefined }).returningAll().execute(),
        ).resolves.toEqual([{ id: 2, enabled: true }])

        await expect(db.migrate().plan()).resolves.toEqual({ steps: [] })
      })
    },
  )
}

function registerZodWriteIntegration(adapter: DialectIntegrationAdapter): void {
  registerDefaultValuesIntegration(adapter)

  registerDialectIntegrationScenario(
    adapter,
    ['query', 'migration', 'convergence'],
    'should apply Zod defaults and transforms once on literal writes only',
    async () => {
      const fixture = zodWriteTable()
      const { Rows, calls } = fixture
      await adapter.withDatabase([Rows], async ({ db, readColumnTypes }) => {
        await db.migrate().execute()
        expect(await readColumnTypes('zod_writes')).toHaveProperty('stored_count')
        expect(calls).toEqual({ defaults: 0, transforms: 0 })
        const [first] = await db
          .insert(Rows)
          .values({ key: 'a', note: null })
          .returningAll()
          .execute()

        expect(first).toEqual({
          id: 1,
          key: 'a',
          note: null,
          extra: null,
          enabled: true,
          count: 6,
        })

        expect(calls).toEqual({ defaults: 1, transforms: 1 })

        await assertZodUpdates(db, fixture, first.id)
      })
    },
  )
}

function registerZodStorageIntegration(adapter: DialectIntegrationAdapter): void {
  registerDialectIntegrationScenario(
    adapter,
    ['query', 'migration', 'convergence'],
    'should round-trip scalar and nested Zod storage codecs',
    () => assertZodStorageCodecs(adapter),
  )

  registerDialectIntegrationScenario(
    adapter,
    ['query'],
    'should report an async RETURNING decoder after the write takes effect',
    () => assertAsyncReturningDecoder(adapter),
  )

  registerDialectIntegrationScenario(
    adapter,
    ['query', 'migration', 'convergence'],
    'should enforce Zod references and infer aliased joins',
    () => assertZodReferences(adapter),
  )

  registerDialectIntegrationScenario(
    adapter,
    ['query', 'migration', 'convergence'],
    'should preserve Zod JSON and composite values across providers',
    () => assertZodCompositeStorage(adapter),
  )

  registerDialectIntegrationScenario(
    adapter,
    ['query', 'migration', 'convergence'],
    'should preserve exact Zod scalar values and match equivalent Valibot storage',
    () => assertZodScalarStorage(adapter),
  )
}

function registerZodIntegration(adapter: DialectIntegrationAdapter): void {
  registerZodStorageIntegration(adapter)

  registerDialectIntegrationScenario(
    adapter,
    ['query', 'migration', 'convergence'],
    'should round-trip a native Zod table with the same storage as Valibot',
    async () => {
      await adapter.withDatabase(
        [ZodUsers, ValibotUsers],
        async ({ db, readColumnTypes }) => {
          await db.migrate().execute()
          const types = await readColumnTypes('zod_users')
          expect(types).toHaveProperty('display_name')
          expect(types).toEqual(await readColumnTypes('valibot_users'))
          const user = { id: 'one', displayName: 'Alice', enabled: true }
          expect(() => db.insert(ZodUsers).values({ ...user, displayName: ' ' })).toThrow(
            ValidationError,
          )

          expect(() => db.update(ZodUsers).set({ displayName: '' })).toThrow(
            ValidationError,
          )

          await db
            .insert(ZodUsers)
            .values({ ...user, displayName: ' Alice ' })
            .execute()

          await expect(
            db.from(ZodUsers).where({ enabled: true }).execute(),
          ).resolves.toEqual([user])

          await db.update(ZodUsers).set({ enabled: false }).where({ id: 'one' }).execute()
          const u = alias(ZodUsers, 'u')
          const rows = await db
            .from(u)
            .where(u.enabled, 'eq', false)
            .select([u.displayName, u.enabled])
            .execute()

          expectTypeOf(rows).toEqualTypeOf<{ displayName: string; enabled: boolean }[]>()
          expect(rows).toEqual([{ displayName: 'Alice', enabled: false }])
          await expect(db.migrate().plan()).resolves.toEqual({ steps: [] })
        },
      )
    },
  )
}

/** Registers public, reusable integration behavior for one complete Dialect member. */
function registerDialectIntegrationScenarios(adapter: DialectIntegrationAdapter): void {
  describe(`${adapter.name} shared integration scenarios`, () => {
    validateDialectIntegrationCapabilities(adapter.capabilities)
    registerLifecycleIntegration(adapter)
    registerCrudIntegration(adapter)
    registerZodIntegration(adapter)
    registerZodWriteIntegration(adapter)
    registerTemporalIntegration(adapter)
    registerCompositeIntegrations(adapter)
    registerWriteCountIntegration(adapter)
    registerUpsertIntegration(adapter)
    registerTransactionIntegration(adapter)
    registerDriverErrorIntegration(adapter)
    registerConstraintDriverErrorIntegration(adapter)
    registerQueryDriverErrorIntegration(adapter)

    registerDialectIntegrationScenario(
      adapter,
      ['migration', 'query'],
      'should execute a portable Migration Plan',
      async () => {
        await adapter.withDatabase([ContractRecords], async ({ db }) => {
          const plan = await db.migrate().plan()
          expect(plan.steps.map((step) => step.kind)).toEqual([
            'create_table',
            'create_index',
          ])

          expect(plan.steps.every((step) => !('sql' in step))).toBe(true)
          await expect(db.migrate().execute()).resolves.toBeUndefined()
          await db.insert(ContractRecords).values({ label: 'migrated' }).execute()

          await expect(db.from(ContractRecords).execute()).resolves.toMatchObject([
            { label: 'migrated' },
          ])
        })
      },
    )

    registerDialectIntegrationScenario(
      adapter,
      ['convergence', 'migration'],
      'should converge to an empty second plan',
      async () => {
        await adapter.withDatabase([ContractRecords], async ({ db }) => {
          const initial = await db.migrate().plan()
          expect(initial.steps.length).toBeGreaterThan(0)
          await db.migrate().execute()
          await expect(db.migrate().plan()).resolves.toEqual({ steps: [] })
        })
      },
    )
  })
}

export type { IntegrationScenarioRegistrar, DialectIntegrationAdapter }

export {
  validateDialectIntegrationCapabilities,
  shouldRegisterDialectIntegrationScenario,
  registerDialectIntegrationScenario,
  registerDialectIntegrationScenarios,
}
