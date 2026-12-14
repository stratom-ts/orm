import type { CatalogColumn, CatalogTable, Dialect } from '@/dialects'
import type { CanonicalRelationIdentityModule } from '@/migrations/canonicalRelationIdentity'

import { knownDefaultChange } from './declaredMembers'
import { snapshotDefault } from './desiredSchemaSnapshot'
import type {
  DesiredSchemaSnapshotColumn,
  DesiredSchemaSnapshotDefault,
  DesiredSchemaSnapshotTable,
} from './desiredSchemaSnapshotTypes'
import type { MigrationColumnTarget } from './migrationPlan'
import type { DriftFindings } from './schemaDriftTypes'

function evidenceIssue(state: string) {
  return state === 'unsupported' ? 'unsupportedSemantics' : 'incompleteEvidence'
}

/** A missing comparison key never proves equality, even for familiar native SQL. */
function compareDefault(
  expected: DesiredSchemaSnapshotDefault,
  observed: CatalogColumn['default'],
  target: MigrationColumnTarget,
  findings: DriftFindings,
): void {
  if (observed.state === 'absent') {
    if (expected.kind !== 'none')
      findings.difference(target, 'databaseDefault', 'changed')

    return
  }

  if (observed.state !== 'present') {
    findings.issue(target, 'databaseDefault', evidenceIssue(observed.state))
    return
  }

  if (expected.kind === 'none') findings.difference(target, 'databaseDefault', 'changed')

  const { native, comparisonKey } = observed.value

  if (comparisonKey.state !== 'present') {
    findings.issue(target, 'databaseDefault', evidenceIssue(comparisonKey.state))
    return
  }

  // Only presence can be compared when the baseline value was redacted.
  if (expected.kind === 'none' || expected.kind === 'redacted') return

  // The baseline is a known keyword. A different comparison key (including a
  // literal) proves drift. A matching key alone can hide a stripped cast.
  const normalized = comparisonKey.value
  const key = snapshotDefault({ sql: normalized, normalized })

  if (key.kind === 'redacted' || knownDefaultChange(expected, key))
    findings.difference(target, 'databaseDefault', 'changed')
  else if (snapshotDefault({ sql: native, normalized }).kind === 'redacted')
    findings.issue(target, 'databaseDefault', 'unsupportedSemantics')
}

function compareGeneration(
  expected: DesiredSchemaSnapshotColumn['generation'],
  rowidAlias: boolean,
  observed: CatalogColumn['generation'],
  target: MigrationColumnTarget,
  findings: DriftFindings,
): void {
  if (observed.state !== 'absent' && observed.state !== 'present') {
    findings.issue(target, 'generation', evidenceIssue(observed.state))
    return
  }

  const generation = observed.state === 'present' ? observed.value : null

  if (generation?.kind === 'computed') {
    findings.issue(target, 'generation', 'unsupportedSemantics')
    return
  }

  const alias = generation?.kind === 'rowidAlias' || generation?.kind === 'autoIncrement'
  const actual =
    generation?.kind === 'identity'
      ? generation.mode
      : generation?.kind === 'autoIncrement' || generation?.autoIncrement
        ? 'autoIncrement'
        : null

  if (alias !== rowidAlias || actual !== expected)
    findings.difference(target, 'generation', 'changed')
}

function compareStorage(
  desired: DesiredSchemaSnapshotColumn,
  live: CatalogColumn,
  schema: Dialect['schema'],
  singlePrimaryKey: boolean,
  target: MigrationColumnTarget,
  findings: DriftFindings,
): void {
  const { dataType, nullable } = live

  if (dataType.state !== 'present')
    findings.issue(target, 'dataType', evidenceIssue(dataType.state))
  else if (
    dataType.value.userDefined.state === 'present' ||
    schema.normalizeDataType(desired.dataType) !==
      schema.normalizeDataType(dataType.value.comparisonKey)
  )
    findings.difference(target, 'dataType', 'changed')
  else if (dataType.value.userDefined.state !== 'absent')
    findings.issue(target, 'dataType', evidenceIssue(dataType.value.userDefined.state))

  const expectedNullable = !desired.notNull

  if (nullable.state !== 'present')
    findings.issue(target, 'notNull', evidenceIssue(nullable.state))
  else if (nullable.value !== expectedNullable)
    findings.difference(target, 'notNull', 'changed')

  // SQLite permits AUTOINCREMENT exactly on single INTEGER primary keys. Such a
  // key aliases the rowid even when the declaration omits AUTOINCREMENT.
  const rowidAlias =
    schema.supportsSnapshotGeneration?.(
      'autoIncrement',
      desired.dataType,
      singlePrimaryKey,
    ) ?? false

  compareGeneration(desired.generation, rowidAlias, live.generation, target, findings)
  compareDefault(desired.databaseDefault, live.default, target, findings)
}

/** Compare the original baseline members, including those removed from the application. */
export function compareDriftColumns(
  desired: DesiredSchemaSnapshotTable,
  live: CatalogTable,
  identities: CanonicalRelationIdentityModule,
  schema: Dialect['schema'],
  findings: DriftFindings,
): void {
  const { identity: relation, primaryKey } = desired
  const { coverage, items } = live.columns

  if (coverage.state !== 'complete') {
    findings.issue(
      { kind: 'relation', relation },
      'column',
      evidenceIssue(coverage.state),
    )

    if (coverage.state !== 'partial') return
  }

  const observed = new Map<string, CatalogColumn | null>()
  for (const column of items) {
    const key = identities.member('column', column.name).comparisonKey
    observed.set(key, observed.has(key) ? null : column)
  }

  for (const column of desired.columns) {
    const target = { kind: 'column' as const, relation, column: column.identifier }
    const key = column.identifier.comparisonKey
    const current = observed.get(key)
    observed.delete(key)

    if (current === null) findings.issue(target, 'column', 'ambiguousMatch')
    else if (current) {
      const single = primaryKey.length === 1 && primaryKey[0].comparisonKey === key
      compareStorage(column, current, schema, single, target, findings)
    } else if (coverage.state === 'complete')
      findings.difference(target, 'column', 'missing')
  }

  if (desired.shape === 'additive') return

  for (const extra of observed.values()) {
    if (!extra) {
      findings.issue({ kind: 'relation', relation }, 'column', 'ambiguousMatch')
      continue
    }

    const column = identities.member('column', extra.name)
    findings.difference({ kind: 'column', relation, column }, 'column', 'extra')
  }
}
