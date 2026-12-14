import type { MigrationTarget } from './migrationPlan'

type DriftProperty =
  | 'namespace'
  | 'relation'
  | 'column'
  | 'dataType'
  | 'notNull'
  | 'databaseDefault'
  | 'generation'
  | 'primaryKey'
  | 'unique'
  | 'reference'
  | 'index'

/** Keep catalog values, native definitions and diagnostic text out of the report. */
type DriftDifference = Readonly<{
  target: MigrationTarget
  property: DriftProperty
  kind: 'missing' | 'extra' | 'changed' | 'invalid'
}>

type DriftIssue = Readonly<{
  target: MigrationTarget
  property: DriftProperty
  code:
    | 'incompleteEvidence'
    | 'unsupportedSemantics'
    | 'ambiguousMatch'
    | 'redactedDefault'
}>

type DriftFindings = {
  difference(
    target: MigrationTarget,
    property: DriftProperty,
    kind: DriftDifference['kind'],
  ): void
  issue(target: MigrationTarget, property: DriftProperty, code: DriftIssue['code']): void
}

type SchemaDrift =
  | Readonly<{
      status: 'complete'
      differences: readonly DriftDifference[]
      issues: readonly []
    }>
  | Readonly<{
      status: 'incomplete'
      differences: readonly DriftDifference[]
      issues: readonly DriftIssue[]
    }>
  | Readonly<{
      status: 'unavailable'
      differences: readonly []
      issues: readonly Readonly<{
        code:
          | 'invalidSnapshot'
          | 'unsupportedFormat'
          | 'incompatibleEnvironment'
          | 'invalidCatalog'
          | 'unavailableEvidence'
          | 'transactionIsolation'
      }>[]
    }>

export type { DriftDifference, DriftFindings, DriftIssue, DriftProperty, SchemaDrift }
