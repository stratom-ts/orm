import type { Client, QueryResult } from 'pg'
import { integer, nullable, number, pipe, string } from 'valibot'
import { beforeAll, describe, expect, it } from 'vitest'

import { driftCatalogRequest } from '@/ddl/driftScope'
import { compareSchemaDrift } from '@/ddl/schemaDrift'
import type {
  CatalogFact,
  CatalogNamespace,
  CatalogRelation,
  CatalogSet,
  CatalogSnapshot,
  CatalogTable,
} from '@/dialects/catalog'
import type { CanonicalNamespaceSegment, DesiredSchemaSnapshot } from '@/index'
import {
  column,
  createDesiredSchemaSnapshot,
  defineTable,
  postgresDialect,
  reference,
} from '@/index'
import { createCatalogRequest } from '@/migrations/migrationOwnership'

import { waitForPostgres } from './postgres.setup'
import { quoteIdentifier, withPostgresDatabase } from './postgresIntegration'

const CatalogParents = defineTable(
  'catalog_parents',
  {
    id: pipe(
      number(),
      integer(),
      column({ generation: { kind: 'identity', mode: 'byDefault' } }),
    ),
    code: pipe(
      string(),
      column({ databaseDefault: { kind: 'literal', value: 'literal()' } }),
    ),
  },
  {
    primaryKey: 'id',
    indexes: [{ name: 'catalog_parents_code_uidx', columns: ['code'], unique: true }],
  },
)

const CatalogChildren = defineTable(
  'catalog_children',
  { id: string(), parentId: reference(CatalogParents, 'id'), label: string() },
  {
    primaryKey: 'id',
    indexes: [{ name: 'catalog_children_label_idx', columns: ['label'] }],
  },
)

const CatalogLookup = defineTable(
  'catalog_lookup',
  { id: string(), a: nullable(string()), b: nullable(string()) },
  { primaryKey: 'id' },
)

/**
 * Checks ordered foreign-key source and target columns with their native referential
 * actions.
 *
 * @param namespace - Ordered role-tagged namespace segments used for identity resolution.
 */
function assertForeignKeyEvidence(
  namespace:
    | Readonly<{
        identity: readonly CanonicalNamespaceSegment[]
        owner: CatalogFact<string>
        relations: CatalogSet<CatalogRelation>
      }>
    | undefined,
) {
  const children = namespace?.relations.items.find(
    ({ identity }) => identity.relation.spelling === 'catalog_children',
  )

  if (children?.table.state !== 'present') throw new Error('Expected child table')

  expect(children.table.value.foreignKeys.items[0]).toMatchObject({
    referencedRelation: { relation: { spelling: 'catalog_parents' } },
    referencedColumns: ['id'],
    semantics: { state: 'present' },
  })
}

/**
 * Checks real PostgreSQL relation identities and decoded table evidence within the
 * requested scope.
 *
 * @param namespace - Ordered role-tagged namespace segments used for identity resolution.
 */
function assertCatalogRelations(namespace: CatalogNamespace | undefined): void {
  const parents = namespace?.relations.items.find(
    ({ identity }) => identity.relation.spelling === 'catalog_parents',
  )

  expect(parents).toMatchObject({
    kind: 'table',
    nativeDefinition: { state: 'unsupported', by: 'adapter' },
    table: { state: 'present' },
  })

  if (parents?.table.state !== 'present') throw new Error('Expected parent table')

  expect(parents.table.value.primaryKey).toMatchObject({ state: 'present' })

  expect(
    parents.table.value.columns.items.find(({ name }) => name === 'id'),
  ).toMatchObject({
    dataType: { state: 'present' },
    nullable: { state: 'present', value: false },
    generation: {
      state: 'present',
      value: { kind: 'identity', mode: 'byDefault' },
    },
  })

  expect(
    parents.table.value.columns.items.find(({ name }) => name === 'code')?.default,
  ).toMatchObject({ state: 'present' })

  expect(
    parents.table.value.indexes.items.find(
      ({ name }) =>
        name.state === 'present' && name.value === 'catalog_parents_code_uidx',
    ),
  ).toMatchObject({ unique: true, semantics: { state: 'present' } })

  expect(
    parents.table.value.indexes.items.find(
      ({ name }) =>
        name.state === 'present' && name.value === 'catalog_parents_expression_idx',
    ),
  ).toMatchObject({
    semantics: { state: 'unsupported', by: 'adapter' },
    nativeDefinition: { state: 'present' },
  })

  assertForeignKeyEvidence(namespace)
}

/** Checks that optional native features retain their unsupported semantic classification. */
function assertOptionalFeatureEvidence(table: CatalogTable): void {
  const constraint = table.uniqueConstraints.items.find(
    (key) => key.name.state === 'present' && key.name.value === 'feature_nnd',
  )

  const index = table.indexes.items.find(
    (entry) => entry.name.state === 'present' && entry.name.value === 'feature_nnd_index',
  )

  expect(constraint?.semantics.state).toBe('unsupported')
  expect(index?.semantics.state).toBe('unsupported')

  expect(
    table.foreignKeys.items.map((key) => [
      key.name.state === 'present' ? key.name.value : undefined,
      key.semantics.state,
    ]),
  ).toEqual([
    ['feature_subset', 'unsupported'],
    ['feature_whole', 'present'],
  ])
}

/** Reads lookup evidence; a reported version selects compatibility SQL on the same server. */
async function readLookupTable(admin: Client, schema: string, reportedVersion?: string) {
  const snapshot = await postgresDialect.catalog.introspectCatalog(
    {
      async execute({ sql, params }) {
        const rows = (await admin.query<Record<string, unknown>>(sql, [...params])).rows
        return reportedVersion && sql.includes('current_database()')
          ? rows.map((row) => ({ ...row, version: reportedVersion }))
          : rows
      },
    },
    createCatalogRequest([CatalogLookup], [], [{ role: 'schema', spelling: schema }]),
  )

  const table = snapshot.namespaces.items
    .flatMap((namespace) => namespace.relations.items)
    .find((relation) => relation.identity.relation.spelling === 'catalog_lookup')?.table

  if (table?.state !== 'present')
    throw new Error('Expected catalog_lookup table evidence')

  return table.value
}

describe('PostgreSQL catalog optional features', () => {
  beforeAll(waitForPostgres)

  it('should preserve optional-feature evidence across direct and compatibility query paths', async (context) => {
    await withPostgresDatabase([CatalogLookup], async ({ db, admin, schema }) => {
      const version = await admin.query<{ version: string }>(
        "select current_setting('server_version_num') as version",
      )

      if (Number(version.rows[0].version) < 150000) context.skip()

      await db.migrate().execute()
      const relation = `${quoteIdentifier(schema)}.catalog_lookup`
      await admin.query(`
        create table ${quoteIdentifier(schema)}.feature_parent (a text, b text, primary key (a,b));
        alter table ${relation} add constraint feature_nnd unique nulls not distinct (a,b);
        create unique index feature_nnd_index on ${relation} (a) nulls not distinct;
        alter table ${relation} add constraint feature_subset foreign key (a,b)
          references ${quoteIdentifier(schema)}.feature_parent (a,b) on delete set null (a);
        alter table ${relation} add constraint feature_whole foreign key (a,b)
          references ${quoteIdentifier(schema)}.feature_parent (a,b) on delete set null;
      `)

      const direct = await readLookupTable(admin, schema)
      const compatibility = await readLookupTable(admin, schema, '140000')
      expect(direct).toEqual(compatibility)

      assertOptionalFeatureEvidence(direct)
    })
  })
})

/** Compares native member rows with the original joins on ordered and opaque indexes. */
async function assertKeyedMemberEvidence() {
  await withPostgresDatabase([], async ({ admin, schema }) => {
    await admin.query(`
        create table "${schema}".parent(a text, b text, primary key(b,a));
        create table "${schema}".child(x text, y text,
          foreign key(y,x) references "${schema}".parent(b,a));
        create index child_reverse on "${schema}".child(y,x);
        create index child_expression on "${schema}".child((lower(x))) include(y) where y is not null;
        create table "${schema}".empty(id integer);
      `)

    const request = createCatalogRequest(
      [],
      [
        {
          kind: 'completeNamespace',
          namespace: [{ role: 'schema', spelling: schema }],
        },
      ],
    )

    let comparisons = 0
    const snapshot = await postgresDialect.catalog.introspectCatalog(
      {
        async execute(query) {
          const rows = (
            await admin.query<Record<string, unknown>>(query.sql, [...query.params])
          ).rows

          const legacy = query.sql.replaceAll(
            /join lateral \(select attname from pg_attribute\s+where attrelid = (tbl|ref_tbl).oid and attnum = x.attnum offset 0\) a on true/g,
            'join pg_attribute a on a.attrelid = $1.oid and a.attnum = x.attnum',
          )

          expect(rows).toEqual((await admin.query(legacy, [...query.params])).rows)

          if (legacy !== query.sql) comparisons++

          return rows
        },
      },
      request,
    )

    expect(comparisons).toBe(4)
    expect(snapshot.namespaces.items[0].relations.items).toHaveLength(3)
  })
}

describe('PostgreSQL catalog index semantics', () => {
  beforeAll(waitForPostgres)

  it(
    'should preserve ordered member evidence with keyed attribute lookups',
    assertKeyedMemberEvidence,
  )

  it('should distinguish simple indexes from rich operator-class and column semantics', async () => {
    await withPostgresDatabase([CatalogLookup], async ({ db, admin, schema }) => {
      await db.migrate().execute()
      const relation = `${quoteIdentifier(schema)}.catalog_lookup`
      await admin.query(`
        create index lookup_simple on ${relation} (a, b);
        create index lookup_pattern on ${relation} (a text_pattern_ops);
        create index lookup_collation on ${relation} (a collate "C");
        create index lookup_desc on ${relation} (a desc);
        create index lookup_partial on ${relation} (a) where a is not null;
        create index lookup_include on ${relation} (a) include (b);
        create index lookup_expression on ${relation} (lower(a));
      `)

      const table = await readLookupTable(admin, schema)
      expect(table.primaryKey).toMatchObject({
        state: 'present',
        value: { semantics: { state: 'present' } },
      })

      expect(
        table.indexes.items.map((index) => [
          index.name.state === 'present' ? index.name.value : undefined,
          index.semantics.state,
        ]),
      ).toEqual([
        ['lookup_collation', 'unsupported'],
        ['lookup_desc', 'unsupported'],
        ['lookup_expression', 'unsupported'],
        ['lookup_include', 'unsupported'],
        ['lookup_partial', 'unsupported'],
        ['lookup_pattern', 'unsupported'],
        ['lookup_simple', 'present'],
      ])
    })
  })
})

describe('PostgreSQL catalog column collations', () => {
  beforeAll(waitForPostgres)

  it('should compare index collations with their columns rather than the database default', async () => {
    await withPostgresDatabase([CatalogLookup], async ({ db, admin, schema }) => {
      await db.migrate().execute()
      const relation = `${quoteIdentifier(schema)}.catalog_lookup`
      await admin.query(`
        alter table ${relation} alter column a type text collate "C";
        alter table ${relation} add constraint lookup_unique unique (a, b);
        create index lookup_matching on ${relation} (a collate "C");
      `)

      const table = await readLookupTable(admin, schema)
      expect(table.uniqueConstraints.items).toMatchObject([
        { columns: ['a', 'b'], semantics: { state: 'present' } },
      ])

      expect(table.indexes.items).toMatchObject([
        { columns: ['a'], semantics: { state: 'present' } },
      ])
    })
  })
})

async function readDrift(admin: Client, baseline: DesiredSchemaSnapshot) {
  const catalog = await postgresDialect.catalog.introspectCatalog(
    {
      execute: async ({ sql, params }) =>
        (await admin.query<Record<string, unknown>>(sql, [...params])).rows,
    },
    driftCatalogRequest(baseline),
  )

  return compareSchemaDrift(baseline, catalog)
}

it('should compare PostgreSQL baseline members independently of the current plan', async () => {
  await waitForPostgres()
  const Users = defineTable(
    'users',
    { id: string(), email: string() },
    { primaryKey: 'id' },
  )

  const Current = defineTable('users', { id: string() }, { primaryKey: 'id' })
  await withPostgresDatabase([Users], async ({ db, createDatabase, schema, admin }) => {
    await db.migrate().execute()
    const current = createDatabase([Current])
    await admin.query(`set search_path to ${quoteIdentifier(schema)}`)
    const database = await admin.query<{ name: string }>(
      'select current_database() as name',
    )

    const baseline = createDesiredSchemaSnapshot({
      dialect: 'postgresql',
      schemas: [Users],
      namespaceContext: {
        writableDefault: [
          { role: 'database', spelling: database.rows[0].name },
          { role: 'schema', spelling: schema },
        ],
      },
    })

    expect(await readDrift(admin, baseline)).toEqual({
      status: 'complete',
      differences: [],
      issues: [],
    })

    await admin.query("alter table users alter column email set default 'private'")
    const result = await readDrift(admin, baseline)
    expect(result.differences).toMatchObject([
      { property: 'databaseDefault', kind: 'changed' },
    ])

    expect(JSON.stringify(result)).not.toContain('private')

    expect((await current.migrate().plan()).steps).toMatchObject([
      { kind: 'drop_column' },
    ])

    await admin.query('alter table users drop column email')

    expect((await readDrift(admin, baseline)).differences).toMatchObject([
      { property: 'column', kind: 'missing' },
    ])

    expect((await current.migrate().plan()).steps).toEqual([])
  })
})

/**
 * Checks declared-absent relations and native physical-name reservations in the isolated
 * schema.
 *
 * @param catalog - Observed catalog evidence used for desired-schema comparison.
 * @param database - Native database identity or spelling used to scope fixture resources.
 * @param schema - Isolated or resolved SQL schema spelling used for physical relation
 *   access.
 * @param namespace - Ordered role-tagged namespace segments used for identity resolution.
 */
function assertCatalogAbsenceAndReservations(
  catalog: CatalogSnapshot,
  database: QueryResult<{ name: string }>,
  schema: string,
  namespace:
    | Readonly<{
        identity: readonly CanonicalNamespaceSegment[]
        owner: CatalogFact<string>
        relations: CatalogSet<CatalogRelation>
      }>
    | undefined,
) {
  const absent = catalog.request.absentRelations.find(
    ({ relation }) => relation.spelling === 'catalog_missing',
  )

  expect(absent).toEqual({
    namespace: [
      {
        role: 'database',
        identifier: {
          spelling: database.rows[0].name,
          comparisonKey: database.rows[0].name,
        },
      },
      {
        role: 'schema',
        identifier: { spelling: schema, comparisonKey: schema },
      },
    ],
    relation: { spelling: 'catalog_missing', comparisonKey: 'catalog_missing' },
  })

  expect(
    namespace?.relations.items.some(
      ({ identity }) => identity.relation.spelling === 'catalog_missing',
    ),
  ).toBe(false)

  expect(catalog.nameReservations.coverage).toEqual({ state: 'complete' })

  expect(
    catalog.nameReservations.items.some(
      ({ namespace: reservedNamespace, name }) =>
        reservedNamespace.at(-1)?.identifier.spelling === schema &&
        name === 'catalog_missing',
    ),
  ).toBe(false)
}

/**
 * Checks requested namespace coverage and relation ownership against observed native
 * catalog evidence.
 *
 * @param catalog - Observed catalog evidence used for desired-schema comparison.
 * @param schema - Isolated or resolved SQL schema spelling used for physical relation
 *   access.
 * @param database - Native database identity or spelling used to scope fixture resources.
 * @param alternateSchema - Second isolated namespace used to test session-default
 *   behavior.
 */
function assertCatalogScope(
  catalog: CatalogSnapshot,
  schema: string,
  database: QueryResult<{ name: string }>,
  alternateSchema: string,
) {
  expect(catalog.source).toEqual({
    dialect: 'postgresql',
    version: expect.stringMatching(/^\d+$/) as unknown,
  })

  expect(catalog.capabilities).toMatchObject({
    namespaces: { state: 'supported', fidelity: 'native' },
    identity: { state: 'supported', fidelity: 'native' },
    richObjects: { state: 'supported', fidelity: 'opaque' },
  })

  const namespace = catalog.namespaces.items.find(
    ({ identity }) => identity.at(-1)?.identifier.spelling === schema,
  )

  expect(namespace?.relations.coverage).toEqual({
    state: 'partial',
    remainder: {
      state: 'unmanaged',
      reason: 'Relations outside the requested catalog scope are unmanaged',
    },
  })

  assertCatalogAbsenceAndReservations(catalog, database, schema, namespace)

  assertCatalogRelations(namespace)

  const emptyNamespace = catalog.namespaces.items.find(
    ({ identity }) => identity.at(-1)?.identifier.spelling === alternateSchema,
  )

  expect(emptyNamespace).toMatchObject({
    owner: { state: 'present' },
    relations: { items: [], coverage: { state: 'complete' } },
  })
}

/**
 * Requests fixture relations, an absent relation, and complete alternate-namespace
 * coverage.
 *
 * @param registrationDefault - Schema segments used by the registered fixture tables.
 * @param alternateSchema - Empty namespace whose complete coverage is asserted.
 *
 * @returns The exact integration catalog ownership request.
 */
function integrationCatalogRequest(
  registrationDefault: Parameters<typeof createCatalogRequest>[2],
  alternateSchema: string,
) {
  return createCatalogRequest(
    [CatalogParents, CatalogChildren],
    [
      {
        kind: 'absentRelation',
        relation: {
          namespace: registrationDefault,
          relation: 'catalog_missing',
        },
      },
      {
        kind: 'completeNamespace',
        namespace: [{ role: 'schema', spelling: alternateSchema }],
      },
    ],
    registrationDefault,
  )
}

describe('PostgreSQL catalog integration', () => {
  beforeAll(waitForPostgres)

  it('should report present, absent, complete-empty, and unsupported evidence', async () => {
    await withPostgresDatabase(
      [CatalogParents, CatalogChildren],
      async ({ db, schema, alternateSchema, admin }) => {
        await db.migrate().execute()

        await admin.query(
          `create index ${quoteIdentifier('catalog_parents_expression_idx')}
           on ${quoteIdentifier(schema)}.${quoteIdentifier('catalog_parents')} ((lower(code)))`,
        )

        const database = await admin.query<{ name: string }>(
          'select current_database() as name',
        )

        const registrationDefault = [{ role: 'schema' as const, spelling: schema }]
        const request = integrationCatalogRequest(registrationDefault, alternateSchema)
        const catalog = await postgresDialect.catalog.introspectCatalog(
          {
            /** Executes fixture SQL with the configured native observations. */
            async execute(query) {
              return (
                await admin.query<Record<string, unknown>>(query.sql, [...query.params])
              ).rows
            },
          },
          request,
        )

        assertCatalogScope(catalog, schema, database, alternateSchema)
      },
    )
  })
})
