import { expect, onTestFinished, vi } from 'vitest'

import { postgresDialect } from '@/dialects/postgres'

import type { PostgresCatalogSnapshotFixture } from './postgresCatalogFixtures'
import { completePostgresCatalog } from './postgresCatalogFixtures'

/**
 * Supplies only the validation read following an acknowledged fixture write.
 * Initial catalog queries, planning, execution and session cleanup still run.
 * The native PostgreSQL profile verifies that DDL actually produces these facts.
 */
export function observePostgresValidation(snapshot: PostgresCatalogSnapshotFixture) {
  let validated = false

  const observation = vi
    .spyOn(postgresDialect.catalog, 'introspectCatalog')
    .mockImplementationOnce(async (_executor, request) => {
      const catalog = completePostgresCatalog(snapshot, request)
      const requested = catalog.request.relations.map(({ identity }) => ({
        schema: identity.namespace.find(({ role }) => role === 'schema')?.identifier
          .spelling,
        name: identity.relation.spelling,
      }))

      expect(requested).toEqual(
        snapshot.tables.map(({ schema, name }) => ({ schema, name })),
      )

      validated = true
      return catalog
    })

  onTestFinished(() => {
    observation.mockRestore()
    expect(validated, 'missing PostgreSQL validation read').toBe(true)
  })
}
