import { resolveDialect } from '@/dialects'
import type { CatalogSnapshot, CatalogTable } from '@/dialects/catalog'
import type { CanonicalRelationIdentityModule } from '@/migrations/canonicalRelationIdentity'
import { isErrorTag } from '@/utils/error'

import { redactions } from './declaredChanges'
import {
  unsupportedSnapshotVersion,
  validateDesiredSchemaSnapshot,
  validateSnapshotNamespaceContext,
} from './desiredSchemaSnapshotCodec'
import type {
  DesiredSchemaSnapshot,
  DesiredSchemaSnapshotTable,
} from './desiredSchemaSnapshotTypes'
import { compareDriftColumns } from './driftColumns'
import { compareDriftConstraints } from './driftConstraints'
import { projectDriftScope } from './driftScope'
import {
  compareCodeUnits,
  compareMigrationTargets,
  compareNamespaces,
} from './migrationPlan'
import type {
  DriftDifference,
  DriftFindings,
  DriftIssue,
  SchemaDrift,
} from './schemaDriftTypes'

/** Multiple constraints may establish the same difference on one managed property. */
function distinct<T extends DriftDifference | DriftIssue>(values: T[]): T[] {
  const detail = (value: T) => ('kind' in value ? value.kind : value.code)
  const order = (a: T, b: T) =>
    compareMigrationTargets(a.target, b.target) ||
    compareCodeUnits(a.target.kind, b.target.kind) ||
    compareCodeUnits(a.property, b.property) ||
    compareCodeUnits(detail(a), detail(b))

  return values
    .sort(order)
    .filter((item, i) => i === 0 || order(item, values[i - 1]) !== 0)
}

function checkTableEvidence(
  desired: DesiredSchemaSnapshotTable,
  live: CatalogTable,
  findings: DriftFindings,
) {
  const target = { kind: 'relation' as const, relation: desired.identity }

  if (
    live.options.coverage.state !== 'complete' ||
    live.opaqueObjects.coverage.state !== 'complete'
  )
    findings.issue(target, 'relation', 'incompleteEvidence')

  // Unmanaged objects such as triggers are outside the declaration. A native
  // index or constraint that cannot be described cannot prove complete ownership.
  if (
    desired.shape === 'complete' &&
    live.opaqueObjects.items.some(
      (object) => object.kind === 'constraint' || object.kind === 'index',
    )
  )
    findings.issue(target, 'relation', 'unsupportedSemantics')
}

function compareEvidence(
  baseline: DesiredSchemaSnapshot,
  catalog: CatalogSnapshot,
  identities: CanonicalRelationIdentityModule,
): SchemaDrift {
  const differences: DriftDifference[] = []
  const issues: DriftIssue[] = []
  const findings: DriftFindings = {
    difference(target, property, kind) {
      differences.push({ target, property, kind })
    },
    issue(target, property, code) {
      issues.push({ target, property, code })
    },
  }

  const { schema } = resolveDialect(baseline.dialect)
  for (const { target } of redactions(baseline.tables, [], identities))
    findings.issue(target, 'databaseDefault', 'redactedDefault')

  const tables = projectDriftScope(baseline, catalog, identities, findings)
  for (const { desired, live } of tables) {
    checkTableEvidence(desired, live, findings)
    compareDriftColumns(desired, live, identities, schema, findings)
    compareDriftConstraints(desired, live, identities, findings)
  }

  return issues.length
    ? {
        status: 'incomplete',
        differences: distinct(differences),
        issues: distinct(issues),
      }
    : { status: 'complete', differences: distinct(differences), issues: [] }
}

type Unavailable = Extract<SchemaDrift, { status: 'unavailable' }>

function unavailable(code: Unavailable['issues'][number]['code']): Unavailable {
  return { status: 'unavailable', differences: [], issues: [{ code }] }
}

/**
 * Compare original, unprojected catalog facts to the supplied declaration. The
 * caller must establish provenance. This function cannot verify an applied run.
 */
export function compareSchemaDrift(
  baseline: DesiredSchemaSnapshot,
  catalog: CatalogSnapshot,
): SchemaDrift {
  let desired
  try {
    desired = validateDesiredSchemaSnapshot(baseline)
  } catch (cause) {
    if (!isErrorTag(cause, 'SchemaError')) throw cause

    return unavailable(
      unsupportedSnapshotVersion(baseline) ? 'unsupportedFormat' : 'invalidSnapshot',
    )
  }

  if (catalog.source.dialect !== desired.dialect)
    return unavailable('incompatibleEnvironment')

  const dialect = resolveDialect(desired.dialect)
  const identities = dialect.identity.create({
    context: desired.profile.namespaceContext,
  })

  try {
    validateSnapshotNamespaceContext(dialect, catalog.namespaceContext)
    const observed = dialect.identity.create({ context: catalog.namespaceContext })

    if (
      compareNamespaces(identities.resolveNamespace(), observed.resolveNamespace()) !== 0
    )
      return unavailable('incompatibleEnvironment')

    if (
      catalog.capabilities.namespaces.state !== 'supported' ||
      catalog.capabilities.identity.state !== 'supported'
    )
      return unavailable('unavailableEvidence')

    return compareEvidence(desired, catalog, identities)
  } catch (cause) {
    if (!isErrorTag(cause, 'SchemaError')) throw cause

    return unavailable('invalidCatalog')
  }
}
