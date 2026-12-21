import { onTestFinished, vi } from 'vitest'

import { postgresDialect } from '@/dialects/postgres'

import type { PostgresCatalogSnapshotFixture } from './postgresCatalogFixtures'
import { completePostgresCatalog } from './postgresCatalogFixtures'

/**
 * Supplies only the validation read following an acknowledged fixture write.
 * Initial catalog queries, planning, execution and session cleanup still run.
 * The native PostgreSQL profile verifies that DDL actually produces these facts.
 */
export function observePostgresValidation(snapshot: PostgresCatalogSnapshotFixture) {
  const observation = vi
    .spyOn(postgresDialect.catalog, 'introspectCatalog')
    .mockImplementationOnce(async (_executor, request) =>
      completePostgresCatalog(snapshot, request),
    )

  onTestFinished(() => observation.mockRestore())
}
