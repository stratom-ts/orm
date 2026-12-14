import { string } from 'valibot'
import { expect, it, vi } from 'vitest'

import { projectDesiredSchemaSnapshot } from '@/ddl/desiredSchemaSnapshot'
import { planMigration } from '@/ddl/migrationPlan'
import type { ColumnNamingFunction } from '@/index'
import {
  createDesiredSchemaSnapshot,
  defineTable,
  desiredSchemaChecksum,
  parseDesiredSchemaSnapshot,
  postgresDialect,
  serializeDesiredSchemaSnapshot,
} from '@/index'
import {
  createCatalogRequest,
  resolveMigrationOwnership,
} from '@/migrations/migrationOwnership'
import { resolveColumnNames } from '@/schemas/physicalColumn'

import { completePostgresCatalog } from '../dialects/postgresCatalogFixtures'

it('should preserve the v1 wire encoding and UTF-8 checksum', () => {
  const snapshot = createDesiredSchemaSnapshot({
    dialect: 'sqlite',
    namespaceContext: { writableDefault: [{ role: 'database', spelling: 'main' }] },
    schemas: [defineTable('Café', { id: string() }, { primaryKey: 'id' })],
  })

  const expected =
    '{"formatVersion":1,"dialect":"sqlite","profile":{"identityAdapter":"sqlite","namespaceContext":{"writableDefault":[{"role":"database","spelling":"main"}]},"registrationDefault":null},"ownership":{"completeNamespaces":[],"absentRelations":[]},"tables":[{"identity":{"namespace":[{"role":"database","identifier":{"spelling":"main","comparisonKey":"main"}}],"relation":{"spelling":"Café","comparisonKey":"café"}},"shape":"complete","columns":[{"property":"id","identifier":{"spelling":"id","comparisonKey":"id"},"dataType":"TEXT","notNull":true,"unique":false,"generation":null,"databaseDefault":{"kind":"none"},"reference":null}],"primaryKey":[{"spelling":"id","comparisonKey":"id"}],"indexes":[]}]}'

  expect(serializeDesiredSchemaSnapshot(snapshot)).toBe(expected)
  expect(parseDesiredSchemaSnapshot(expected)).toEqual(snapshot)

  expect(desiredSchemaChecksum(snapshot)).toBe(
    '631d740452fb5a260f86f53df04068158dd8aac74c1f3cdbf252a3c80f6964ea',
  )
})

function plannedRegistration() {
  const Users = defineTable(
    'users',
    { id: string(), email: string() },
    {
      primaryKey: 'id',
      indexes: [{ columns: ['email'] }],
    },
  )

  const schemas = [Users]
  const migrationOwnership = [
    { kind: 'relation', relation: Users, shape: 'additive' },
  ] as const

  const namespaceContext = {
    writableDefault: [
      { role: 'database', spelling: 'test' },
      { role: 'schema', spelling: 'app' },
    ],
  } as const

  const catalog = completePostgresCatalog(
    {
      namespaceContext,
      tables: [],
      nameReservations: [],
      constraintNameReservations: [],
    },
    createCatalogRequest(schemas, migrationOwnership),
  )

  return { schemas, migrationOwnership, namespaceContext, catalog }
}

it('should capture resolved registrations without invoking naming again', () => {
  const { schemas, migrationOwnership, namespaceContext, catalog } = plannedRegistration()
  const columns = vi.fn<ColumnNamingFunction>(({ column }) => 'db_' + column)
  const columnNames = resolveColumnNames(schemas, postgresDialect, columns)
  const planning = { ...postgresDialect.migration.planning, columnNames }
  const { identities, profile, desiredTables } = planMigration(
    schemas,
    catalog,
    planning,
    { migrationOwnership },
  )

  columns.mockImplementation(() => 'changed')
  const resolved = projectDesiredSchemaSnapshot({
    dialect: postgresDialect,
    profile,
    identities,
    tables: schemas.map((handle) =>
      desiredTables.get(identities.resolve(handle.getTableMetadata().relation))!,
    ),
    ownership: resolveMigrationOwnership(schemas, migrationOwnership, identities),
    columnNames,
  })

  expect(columns).toHaveBeenCalledTimes(2)

  expect(resolved).toEqual(
    createDesiredSchemaSnapshot({
      dialect: 'postgresql',
      schemas,
      migrationOwnership,
      namespaceContext,
      naming: { columns: ({ column }) => 'db_' + column },
    }),
  )
})
