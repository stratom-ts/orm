import { string } from 'valibot'
import { expect, it } from 'vitest'

import { driftCatalogRequest } from '@/ddl/driftScope'
import { compareSchemaDrift } from '@/ddl/schemaDrift'
import type {
  CatalogCoverage,
  CatalogRelation,
  CatalogSnapshot,
} from '@/dialects/catalog'
import type { DesiredSchemaSnapshot } from '@/index'
import { createDesiredSchemaSnapshot, defineTable } from '@/index'

import { completePostgresCatalog } from '../dialects/postgresCatalogFixtures'
import { columnTarget, namespaceTarget, relationTarget } from '../helpers/planTargets'

const namespaceContext = {
  writableDefault: [
    { role: 'database', spelling: 'test' },
    { role: 'schema', spelling: 'app' },
  ],
} as const

const Users = defineTable('users', { id: string() }, { primaryKey: 'id' })
const options = { dialect: 'postgresql', namespaceContext, schemas: [Users] } as const
const baseline = createDesiredSchemaSnapshot(options)
const whole = createDesiredSchemaSnapshot({
  ...options,
  migrationOwnership: [{ kind: 'completeNamespace' }],
})

const app = namespaceTarget('app')
const users = relationTarget('app', 'users')
const incomplete = { target: app, property: 'namespace', code: 'incompleteEvidence' }
const unknown = { state: 'unknown', reason: 'sensitive metadata' } as const
const partial = { state: 'partial', remainder: unknown } as const
const complete = { state: 'complete' } as const
const missing = { target: users, property: 'relation', kind: 'missing' }

function catalog(snapshot: DesiredSchemaSnapshot, names: string[] = []): CatalogSnapshot {
  return completePostgresCatalog(
    {
      namespaceContext,
      nameReservations: [],
      constraintNameReservations: [],
      tables: names.map((name) => ({
        schema: 'app',
        name,
        columns: [{ name: 'id', dataType: 'text', isNullable: false }],
        primaryKey: { name: name + '_pkey', columns: ['id'] },
      })),
    },
    driftCatalogRequest(snapshot),
  )
}

function withRelations(
  input: CatalogSnapshot,
  items: readonly CatalogRelation[],
  coverage: CatalogCoverage = complete,
): CatalogSnapshot {
  const namespace = input.namespaces.items[0]
  return {
    ...input,
    namespaces: {
      coverage: complete,
      items: [{ ...namespace, relations: { items, coverage } }],
    },
  }
}

it('should request only the baseline scope with its resolved registration default and physical names', () => {
  const Table = defineTable('a."b', { id: string() }, { primaryKey: 'id' })
  const defaultNamespace = [{ role: 'schema', spelling: 'app.alt' }] as const
  const snapshot = createDesiredSchemaSnapshot({
    ...options,
    schemas: [Table],
    defaultNamespace,
    migrationOwnership: [
      { kind: 'relation', relation: Table, shape: 'additive' },
      { kind: 'completeNamespace' },
      { kind: 'absentRelation', relation: { relation: 'old' } },
    ],
  })

  const namespace = [namespaceContext.writableDefault[0], ...defaultNamespace]
  expect(driftCatalogRequest(snapshot)).toEqual({
    registrationDefault: namespace,
    relations: [{ relation: { namespace, relation: 'a."b' }, shape: 'additive' }],
    absentRelations: [{ namespace, relation: 'old' }],
    completeNamespaces: [namespace],
  })
})

it('should compare only owned extras and avoid counting a declared absence twice', () => {
  const absent = { kind: 'absentRelation', relation: { relation: 'old' } } as const
  const exact = createDesiredSchemaSnapshot({ ...options, migrationOwnership: [absent] })
  const all = createDesiredSchemaSnapshot({
    ...options,
    migrationOwnership: [absent, { kind: 'completeNamespace' }],
  })

  const live = catalog(all, ['other', 'old'])
  const extra = (name: string) => ({
    target: relationTarget('app', name),
    property: 'relation',
    kind: 'extra',
  })

  expect(compareSchemaDrift(exact, live)).toEqual({
    status: 'complete',
    differences: [extra('old'), missing],
    issues: [],
  })

  expect(compareSchemaDrift(all, live)).toEqual({
    status: 'complete',
    differences: [extra('old'), extra('other'), missing],
    issues: [],
  })
})

it('should require request evidence before using catalog rows or their absence', () => {
  const exact = catalog(baseline, ['users', 'other'])
  expect(compareSchemaDrift(whole, exact)).toEqual({
    status: 'incomplete',
    differences: [],
    issues: [incomplete],
  })

  const unrelated = { ...exact, request: { ...exact.request, relations: [] } }
  expect(compareSchemaDrift(baseline, unrelated)).toEqual({
    status: 'incomplete',
    differences: [],
    issues: [{ target: users, property: 'relation', code: 'incompleteEvidence' }],
  })
})

it('should permit unmanaged remainders only for individually requested relations', () => {
  const coverage = {
    state: 'partial',
    remainder: { state: 'unmanaged', reason: 'outside scope' },
  } as const

  expect(
    compareSchemaDrift(baseline, withRelations(catalog(baseline), [], coverage)),
  ).toEqual({
    status: 'complete',
    differences: [missing],
    issues: [],
  })

  expect(compareSchemaDrift(whole, withRelations(catalog(whole), [], coverage))).toEqual({
    status: 'incomplete',
    differences: [],
    issues: [incomplete],
  })
})

it('should distinguish missing namespaces from explicit absences in nonexistent namespaces', () => {
  const absent = createDesiredSchemaSnapshot({
    ...options,
    schemas: [],
    migrationOwnership: [{ kind: 'absentRelation', relation: { relation: 'old' } }],
  })

  const live = { ...catalog(whole), namespaces: { items: [], coverage: complete } }
  expect(compareSchemaDrift(whole, live)).toEqual({
    status: 'complete',
    differences: [{ target: app, property: 'namespace', kind: 'missing' }, missing],
    issues: [],
  })

  expect(compareSchemaDrift(absent, live)).toEqual({
    status: 'complete',
    differences: [],
    issues: [],
  })
})

it.each([partial, unknown])(
  'should never infer missing rows under $state coverage',
  (coverage) => {
    const live = catalog(baseline)
    const expected = { status: 'incomplete', differences: [], issues: [incomplete] }
    expect(
      compareSchemaDrift(baseline, { ...live, namespaces: { items: [], coverage } }),
    ).toEqual(expected)

    expect(compareSchemaDrift(baseline, withRelations(live, [], coverage))).toEqual(
      expected,
    )

    const empty = createDesiredSchemaSnapshot({ ...options, schemas: [] })
    expect(
      compareSchemaDrift(empty, {
        ...catalog(empty),
        namespaces: { items: [], coverage },
      }),
    ).toEqual(expected)
  },
)

it('should compare observed members but suppress missing relations under partial evidence', () => {
  const More = defineTable('more', { id: string() }, { primaryKey: 'id' })
  const snapshot = createDesiredSchemaSnapshot({ ...options, schemas: [Users, More] })
  const live = catalog(snapshot, ['users'])
  const [row] = live.namespaces.items[0].relations.items

  if (row.table.state !== 'present') throw new Error('Expected table evidence')

  const changed = {
    ...row,
    table: {
      state: 'present' as const,
      value: { ...row.table.value, columns: { items: [], coverage: complete } },
    },
  }

  const observed = withRelations(live, [changed])
  const expected = {
    status: 'incomplete',
    differences: [
      { target: columnTarget('app', 'users', 'id'), property: 'column', kind: 'missing' },
    ],
    issues: [incomplete],
  }

  expect(
    compareSchemaDrift(snapshot, {
      ...observed,
      namespaces: { ...observed.namespaces, coverage: partial },
    }),
  ).toEqual(expected)

  expect(compareSchemaDrift(snapshot, withRelations(live, [changed], partial))).toEqual(
    expected,
  )
})

it('should reject ambiguous namespaces or relation matches without selecting a row', () => {
  const live = catalog(baseline, ['users', 'users'])
  const [ns] = live.namespaces.items

  expect(compareSchemaDrift(baseline, live)).toEqual({
    status: 'incomplete',
    differences: [],
    issues: [{ target: users, property: 'relation', code: 'ambiguousMatch' }],
  })

  expect(
    compareSchemaDrift(baseline, {
      ...live,
      namespaces: { items: [ns, ns], coverage: complete },
    }),
  ).toEqual({
    status: 'incomplete',
    differences: [],
    issues: [{ target: app, property: 'namespace', code: 'ambiguousMatch' }],
  })
})

it('should reject unmanaged collisions, incompatible object kinds and unavailable definitions', () => {
  const live = catalog(baseline, ['users'])
  const [row] = live.namespaces.items[0].relations.items
  for (const [patch, code] of [
    [{ management: 'unmanaged' }, 'unsupportedSemantics'],
    [{ kind: 'view' }, 'unsupportedSemantics'],
    [{ table: unknown }, 'incompleteEvidence'],
  ] as const) {
    expect(
      compareSchemaDrift(baseline, withRelations(live, [{ ...row, ...patch }])),
    ).toEqual({
      status: 'incomplete',
      differences: [],
      issues: [{ target: users, property: 'relation', code }],
    })
  }
})
