import { string } from 'valibot'
import { expect, it } from 'vitest'

import { driftCatalogRequest } from '@/ddl/driftScope'
import { planMigration } from '@/ddl/migrationPlan'
import { compareSchemaDrift } from '@/ddl/schemaDrift'
import type { CatalogSnapshot, DesiredSchemaSnapshot } from '@/index'
import { createDesiredSchemaSnapshot, defineTable, postgresDialect } from '@/index'

import { completePostgresCatalog } from '../dialects/postgresCatalogFixtures'
import { columnTarget, relationTarget } from '../helpers/planTargets'

const namespaceContext = {
  writableDefault: [
    { role: 'database', spelling: 'test' },
    { role: 'schema', spelling: 'app' },
  ],
} as const

const Users = defineTable(
  'users',
  { id: string(), email: string() },
  { primaryKey: 'id' },
)

const baseline = createDesiredSchemaSnapshot({
  dialect: 'postgresql',
  namespaceContext,
  schemas: [Users],
})

function catalog(name = 'email', opaque = false): CatalogSnapshot {
  return completePostgresCatalog(
    {
      namespaceContext,
      nameReservations: [],
      constraintNameReservations: [],
      tables: [
        {
          schema: 'app',
          name: 'users',
          columns: ['id', name].map((column) => ({
            name: column,
            dataType: 'text',
            isNullable: false,
          })),
          primaryKey: { name: 'users_pkey', columns: ['id'] },
          opaqueObjects: opaque
            ? [
                {
                  kind: 'constraint',
                  name: 'check',
                  nativeDefinition: 'private SQL',
                  reason: 'private diagnostic',
                },
              ]
            : [],
        },
      ],
    },
    driftCatalogRequest(baseline),
  )
}

it('should compare original evidence independently of an explicit current rename', () => {
  const Current = defineTable(
    'users',
    { id: string(), contact: string() },
    { primaryKey: 'id' },
  )

  const observed = catalog()
  const original = {
    ...observed,
    renameDependencies: {
      coverage: { state: 'complete' as const },
      items: observed.namespaces.items[0].relations.items,
    },
  }

  const before = structuredClone(original)
  const planned = planMigration([Current], original, postgresDialect, {
    renames: [{ table: Current, from: 'email', to: 'contact' }],
  })

  expect(planned.plan.steps).toMatchObject([{ kind: 'rename_column' }])

  expect(compareSchemaDrift(baseline, original)).toEqual({
    status: 'complete',
    differences: [],
    issues: [],
  })

  expect(original).toEqual(before)

  expect(compareSchemaDrift(baseline, catalog('contact')).differences).toEqual([
    {
      kind: 'extra',
      property: 'column',
      target: columnTarget('app', 'users', 'contact'),
    },
    {
      kind: 'missing',
      property: 'column',
      target: columnTarget('app', 'users', 'email'),
    },
  ])
})

it('should retain independent facts without copying opaque definitions or diagnostics', () => {
  const result = compareSchemaDrift(baseline, catalog('contact', true))
  expect(result.status).toBe('incomplete')
  expect(result.differences).toHaveLength(2)

  expect(result.issues).toEqual([
    {
      target: relationTarget('app', 'users'),
      property: 'relation',
      code: 'unsupportedSemantics',
    },
  ])

  expect(JSON.stringify(result)).not.toContain('private')
})

it('should refuse invalid declarations and incompatible or unavailable evidence', () => {
  const live = catalog()
  const wrong = { ...baseline, formatVersion: 2 } as unknown as DesiredSchemaSnapshot
  expect(compareSchemaDrift(wrong, live)).toEqual({
    status: 'unavailable',
    differences: [],
    issues: [{ code: 'unsupportedFormat' }],
  })

  const another = {
    ...live,
    namespaceContext: {
      writableDefault: [
        { role: 'database' as const, spelling: 'another' },
        namespaceContext.writableDefault[1],
      ],
    },
  }

  expect(compareSchemaDrift(baseline, another)).toEqual({
    status: 'unavailable',
    differences: [],
    issues: [{ code: 'incompatibleEnvironment' }],
  })

  const unavailable = {
    state: 'unavailable',
    cause: 'permission',
    reason: 'private',
  } as const

  expect(
    compareSchemaDrift(baseline, {
      ...live,
      capabilities: { ...live.capabilities, identity: unavailable },
    }),
  ).toEqual({
    status: 'unavailable',
    differences: [],
    issues: [{ code: 'unavailableEvidence' }],
  })
})
