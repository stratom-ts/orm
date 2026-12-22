import { nullable, pipe, string } from 'valibot'
import { expect, it } from 'vitest'

import { planMigration } from '@/ddl/migrationPlan'
import type { MigrationColumnRename } from '@/ddl/renameColumn'
import { hasPendingColumnRenames } from '@/ddl/renameColumn'
import type { CatalogSnapshot } from '@/dialects/catalog'
import type { TableHandle } from '@/index'
import { column, defineTable, postgresDialect } from '@/index'
import { createCatalogRequest } from '@/migrations/migrationOwnership'

import { completePostgresCatalog } from '../dialects/postgresCatalogFixtures'
import { columnTarget, identifier } from '../helpers/planTargets'

const User = defineTable(
  'users',
  { id: string(), fullName: nullable(string()), second: nullable(string()) },
  { primaryKey: 'id' },
)

const context = {
  writableDefault: [
    { role: 'database' as const, spelling: 'test' },
    { role: 'schema' as const, spelling: 'public' },
  ],
}

const intent: MigrationColumnRename = { table: User, from: 'displayName', to: 'fullName' }

function observedTable(name: string, columns: string[]) {
  return {
    schema: 'public',
    name,
    columns: columns.map((column) => ({
      name: column,
      dataType: 'text',
      isNullable: column !== 'id',
    })),
    primaryKey: { name: `${name}_pkey`, columns: ['id'] },
  }
}

function catalog(
  names = ['id', 'displayName', 'second'],
  handles: TableHandle[] = [User],
  extraTables: ReturnType<typeof observedTable>[] = [],
): CatalogSnapshot {
  const snapshot = completePostgresCatalog(
    {
      namespaceContext: context,
      nameReservations: [],
      constraintNameReservations: [],
      tables: [observedTable('users', names), ...extraTables],
    },
    createCatalogRequest(handles, []),
  )

  return {
    ...snapshot,
    renameDependencies: {
      coverage: { state: 'complete' },
      items: snapshot.namespaces.items.flatMap((namespace) => namespace.relations.items),
    },
  }
}

function plan(renames: readonly MigrationColumnRename[], snapshot = catalog()) {
  return planMigration([User], snapshot, postgresDialect, { renames })
}

it.each([
  [['id', 'displayName', 'second'], true],
  [['id', 'fullName', 'second'], false],
] as const)(
  'should detect pending storage from %j without lowering the desired graph',
  (names, pending) => {
    const planning = {
      ...postgresDialect,
      schema: {
        ...postgresDialect.schema,
        lowerDesiredSchema() {
          throw new Error('Dependency preflight must not lower the desired graph')
        },
      },
    }

    const snapshot = catalog([...names])
    expect(hasPendingColumnRenames(snapshot, planning, { renames: [intent] })).toBe(
      pending,
    )
  },
)

const Other = defineTable(
  'other',
  { id: string(), fullName: nullable(string()) },
  { primaryKey: 'id' },
)

const other = { table: Other, from: 'displayName', to: 'fullName' }
const second = { table: User, from: 'alternate', to: 'second' }

it.each([
  ['original order', [User, Other], [intent, second, other]],
  ['reversed registrations', [Other, User], [intent, second, other]],
  ['reversed intents', [User, Other], [other, second, intent]],
  ['a duplicate intent', [Other, User], [second, intent, other, intent]],
] as const)(
  'should plan each rename once in target order with %s',
  (_, handles, renames) => {
    const original = catalog(
      ['id', 'displayName', 'alternate'],
      [User, Other],
      [observedTable('other', ['id', 'displayName'])],
    )

    const inputs = () => ({
      registrations: handles.map((handle) => handle.getTableMetadata()),
      renames: renames.map(({ table, from, to }) => ({
        table: table.getTableMetadata(),
        from,
        to,
      })),
      original,
    })

    const before = structuredClone(inputs())

    const planned = planMigration(handles, original, postgresDialect, { renames })

    expect(planned.plan).toEqual({
      steps: [
        {
          kind: 'rename_column',
          target: columnTarget('public', 'other', 'fullName'),
          from: identifier('displayName'),
        },
        {
          kind: 'rename_column',
          target: columnTarget('public', 'users', 'fullName'),
          from: identifier('displayName'),
        },
        {
          kind: 'rename_column',
          target: columnTarget('public', 'users', 'second'),
          from: identifier('alternate'),
        },
      ],
    })

    expect(planned.originalCatalogSnapshot).toBe(original)
    expect(inputs()).toEqual(before)
  },
)

it.each([
  ['same key', [{ ...intent, from: 'fullName' }]],
  ['missing destination', [{ ...intent, to: 'missing' }]],
  ['desired source', [{ ...intent, from: 'second' }]],
  ['fan out', [intent, { ...intent, to: 'second' }]],
  ['fan in', [intent, { ...intent, from: 'another' }]],
  ['chain', [intent, { ...intent, from: 'fullName', to: 'second' }]],
  ['cycle', [intent, { ...intent, from: 'fullName', to: 'displayName' }]],
  [
    'unregistered',
    [
      {
        ...intent,
        table: defineTable(
          'users',
          { id: string(), fullName: string() },
          { primaryKey: 'id' },
        ),
      },
    ],
  ],
  ['empty identifier', [{ ...intent, from: '' }]],
  ['NUL identifier', [{ ...intent, from: 'bad\0name' }]],
] as const)('should reject %s mappings', (_reason, renames) => {
  expect(() => plan(renames)).toThrow(/./)
})

it.each([
  ['id', 'displayName', 'fullName', 'second'],
  ['id', 'second'],
])('should reject conflicting observed names %j', (...names) => {
  expect(() => plan([intent], catalog(names))).toThrow('exactly one')
})

it('should require complete dependency coverage and target evidence', () => {
  expect(() => plan([intent], { ...catalog(), renameDependencies: undefined })).toThrow(
    'complete dependency',
  )

  expect(() =>
    plan([intent], {
      ...catalog(),
      renameDependencies: { coverage: { state: 'complete' }, items: [] },
    }),
  ).toThrow('omits rename target')
})

it('should reject unavailable inbound table evidence instead of assuming no dependency', () => {
  const original = catalog()
  const target = original.renameDependencies!.items[0]
  const hidden = {
    ...target,
    identity: {
      ...target.identity,
      relation: { spelling: 'hidden', comparisonKey: 'hidden' },
    },
    table: {
      state: 'unavailable' as const,
      cause: 'permission' as const,
      reason: 'restricted',
    },
  }

  expect(() =>
    plan([intent], {
      ...original,
      renameDependencies: { coverage: { state: 'complete' }, items: [target, hidden] },
    }),
  ).toThrow('missing dependency table evidence')
})

it('should treat an observed destination as satisfied while still planning residual drift', () => {
  const Required = defineTable(
    'users',
    { id: string(), fullName: string(), second: nullable(string()) },
    { primaryKey: 'id' },
  )

  const original = catalog(['id', 'fullName', 'second'], [Required])
  const planned = planMigration([Required], original, postgresDialect, {
    renames: [{ table: Required, from: 'displayName', to: 'fullName' }],
  })

  expect(planned.plan.steps).toMatchObject([
    { kind: 'set_not_null', target: { column: { spelling: 'fullName' } } },
  ])
})

it('should use physical destination names rather than application property names', () => {
  const Physical = defineTable(
    'users',
    {
      id: string(),
      fullName: pipe(nullable(string()), column({ name: 'full_name' })),
      second: nullable(string()),
    },
    { primaryKey: 'id' },
  )

  const original = catalog(undefined, [Physical])
  expect(() =>
    planMigration([Physical], original, postgresDialect, {
      renames: [{ table: Physical, from: 'displayName', to: 'fullName' }],
    }),
  ).toThrow('physical column')

  expect(
    planMigration([Physical], original, postgresDialect, {
      renames: [{ table: Physical, from: 'displayName', to: 'full_name' }],
    }).plan.steps,
  ).toMatchObject([
    { kind: 'rename_column', target: { column: { spelling: 'full_name' } } },
  ])
})
