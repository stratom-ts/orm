import type { NamespaceContext } from '@/migrations/canonicalRelationIdentity'
import type { Executor } from '@/query'
import { withQuerySource } from '@/query/executor'

import { compareDesiredSchemas } from './declaredChanges'
import type { DesiredSchemaComparison } from './declaredChangesTypes'
import type {
  DesiredSchemaCompatibility,
  DesiredSchemaSnapshot,
} from './desiredSchemaSnapshotTypes'
import { driftCatalogRequest } from './driftScope'
import type { MigrateBuilderOptions } from './migrate'
import type { HistorySession } from './migrationHistory'
import {
  currentSnapshot,
  resolveMigrationBaseline,
  withHistoryRead,
} from './migrationHistory'
import type { MigrationBaseline } from './migrationHistoryTypes'
import { compareSchemaDrift } from './schemaDrift'
import type { SchemaDrift } from './schemaDriftTypes'

/**
 * A complete report can contain differences. Only a verified run anchors both
 * comparisons.
 */
type MigrationReport =
  | Readonly<{
      status: 'unavailable'
      baseline: MigrationBaseline
      declared: null
      drift: null
    }>
  | Readonly<{
      status: 'complete' | 'incomplete'
      baseline: MigrationBaseline
      declared: DesiredSchemaComparison
      drift: SchemaDrift
    }>

function unavailable(baseline: MigrationBaseline): MigrationReport {
  return { status: 'unavailable', baseline, declared: null, drift: null }
}

/** Verify handle membership before reducing explicit intent to physical identifiers. */
function compareDeclarations(
  options: MigrateBuilderOptions,
  previous: DesiredSchemaSnapshot,
  current: DesiredSchemaSnapshot,
  compatibility: DesiredSchemaCompatibility | null,
): DesiredSchemaComparison {
  const { renames, schemas, migration, defaultNamespace } = options

  if (!renames?.length) return compareDesiredSchemas(previous, current)

  if (renames.some(({ table }) => !schemas.includes(table)))
    return {
      status: 'unavailable',
      compatibility,
      differences: [],
      issues: [{ code: 'invalidRename' }],
    }

  const identities = migration.planning.identity.create({
    context: current.profile.namespaceContext,
    registrationDefault: defaultNamespace,
  })

  return compareDesiredSchemas(previous, current, {
    renames: renames.map(({ table, from, to }) => ({
      relation: identities.resolve(table.getTableMetadata().relation),
      from,
      to,
    })),
  })
}

/** Drift always uses the original baseline scope, independent of current rename intent. */
async function observeDrift(
  executor: Executor,
  session: HistorySession,
  options: MigrateBuilderOptions,
  previous: DesiredSchemaSnapshot,
  current: DesiredSchemaSnapshot,
): Promise<SchemaDrift> {
  if (
    options.inTransaction &&
    (await session.dialect.migration.history?.consistentRead?.(executor)) === false
  )
    return {
      status: 'unavailable',
      differences: [],
      issues: [{ code: 'transactionIsolation' }],
    }

  // Baseline selection proved identical effective scope. Asking for current claims
  // also catches a new explicit history target inside a completely owned namespace.
  const catalog = await options.migration.catalog.introspectCatalog(
    withQuerySource(executor, 'catalog'),
    { ...driftCatalogRequest(current), historyEnabled: true },
  )

  return compareSchemaDrift(previous, catalog)
}

async function compareOnSession(
  executor: Executor,
  session: HistorySession,
  options: MigrateBuilderOptions,
  context?: NamespaceContext,
): Promise<MigrationReport> {
  if (!context) return unavailable({ state: 'unavailable', reason: 'namespaceContext' })

  const current = currentSnapshot(options, session.dialect, context)
  const baseline = await resolveMigrationBaseline(executor, session, current)

  if (
    (baseline.state !== 'verified' && baseline.state !== 'uncertain') ||
    !baseline.baseline
  )
    return unavailable(baseline)

  const previous = baseline.baseline.request.snapshot
  const declared = compareDeclarations(options, previous, current, baseline.compatibility)
  const drift = await observeDrift(executor, session, options, previous, current)
  const complete =
    baseline.state === 'verified' &&
    declared.status === 'complete' &&
    drift.status === 'complete'

  return { status: complete ? 'complete' : 'incomplete', baseline, declared, drift }
}

/** Pin baseline selection and live observation to one history read transaction. */
function readMigrationReport(options: MigrateBuilderOptions): Promise<MigrationReport> {
  const { historyDialect: dialect, applicationId } = options

  if (!dialect) return Promise.resolve(unavailable({ state: 'disabled' }))

  return options.runOperation((executor, databaseIdentity, discard, _cancel, context) => {
    const session = { dialect, databaseIdentity, applicationId }
    return withHistoryRead(executor, session, discard, !!options.inTransaction, () =>
      compareOnSession(executor, session, options, context),
    )
  })
}

export type { MigrationReport }
export { readMigrationReport }
