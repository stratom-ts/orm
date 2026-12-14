import type {
  CatalogNamespace,
  CatalogRelation,
  CatalogRequest,
  CatalogSnapshot,
  CatalogTable,
} from '@/dialects/catalog'
import type {
  CanonicalRelationIdentity,
  CanonicalRelationIdentityModule,
  CanonicalRelationRegistry,
} from '@/migrations/canonicalRelationIdentity'

import type {
  DesiredSchemaSnapshot,
  DesiredSchemaSnapshotTable,
} from './desiredSchemaSnapshotTypes'
import { compareCodeUnits, compareNamespaces } from './migrationPlan'
import type { DriftFindings } from './schemaDriftTypes'

type Namespace = CanonicalRelationIdentity['namespace']
type Match = { desired: DesiredSchemaSnapshotTable; live: CatalogTable }

function namespaceInput(namespace: Namespace) {
  return namespace.map(({ role, identifier }) => ({
    role,
    spelling: identifier.spelling,
  }))
}

function relationInput({ namespace, relation }: CanonicalRelationIdentity) {
  return { namespace: namespaceInput(namespace), relation: relation.spelling }
}

/** Observe exactly the verified declaration, including relations removed since then. */
function driftCatalogRequest(baseline: DesiredSchemaSnapshot): CatalogRequest {
  const { registrationDefault } = baseline.profile
  return {
    relations: baseline.tables.map(({ identity, shape }) => ({
      relation: relationInput(identity),
      shape,
    })),
    absentRelations: baseline.ownership.absentRelations.map(relationInput),
    completeNamespaces: baseline.ownership.completeNamespaces.map(namespaceInput),
    ...(registrationDefault ? { registrationDefault } : {}),
  }
}

type RelationScope = {
  identity: CanonicalRelationIdentity
  desired?: DesiredSchemaSnapshotTable
  observed?: CatalogRelation
  ambiguous?: boolean
  extra?: boolean
}

type NamespaceScope = {
  namespace: Namespace
  complete: boolean
  relations: Map<string, RelationScope>
}

/** A relation key is local to its canonical, role-tagged namespace. */
function baselineScopes(baseline: DesiredSchemaSnapshot): NamespaceScope[] {
  const scopes: NamespaceScope[] = []
  function scope(namespace: Namespace): NamespaceScope {
    const found = scopes.find((entry) => !compareNamespaces(entry.namespace, namespace))

    if (found) return found

    const entry: NamespaceScope = { namespace, complete: false, relations: new Map() }
    scopes.push(entry)
    return entry
  }

  for (const namespace of baseline.ownership.completeNamespaces)
    scope(namespace).complete = true

  for (const desired of baseline.tables) {
    const { identity } = desired
    scope(identity.namespace).relations.set(identity.relation.comparisonKey, {
      identity,
      desired,
    })
  }

  for (const identity of baseline.ownership.absentRelations)
    scope(identity.namespace).relations.set(identity.relation.comparisonKey, { identity })

  return scopes
}

/** Partial coverage is sufficient only when its remainder lies outside an exact request. */
function coversRelations(observed: CatalogNamespace, requestedAll: boolean): boolean {
  const { coverage } = observed.relations
  return (
    coverage.state === 'complete' ||
    (!requestedAll &&
      coverage.state === 'partial' &&
      coverage.remainder.state === 'unmanaged')
  )
}

function observeRelations(scope: NamespaceScope, observed: CatalogNamespace): void {
  for (const { management, identity } of scope.complete ? observed.relations.items : []) {
    if (management !== 'managed') continue

    const key = identity.relation.comparisonKey
    const current = scope.relations.get(key)

    if (
      !current ||
      (current.extra &&
        compareCodeUnits(identity.relation.spelling, current.identity.relation.spelling) <
          0)
    )
      scope.relations.set(key, { identity, extra: true })
  }

  for (const relation of observed.relations.items) {
    const entry = scope.relations.get(relation.identity.relation.comparisonKey)

    if (!entry) continue

    if (entry.observed) entry.ambiguous = true
    else entry.observed = relation
  }
}

function projectRelation(
  { identity, desired, observed, ambiguous }: RelationScope,
  findings: DriftFindings,
  matches: Match[],
): void {
  const target = { kind: 'relation' as const, relation: identity }

  if (ambiguous) {
    findings.issue(target, 'relation', 'ambiguousMatch')
  } else if (!observed) {
    if (desired) findings.difference(target, 'relation', 'missing')
  } else if (
    observed.management === 'unmanaged' ||
    (observed.kind !== 'table' && observed.kind !== 'partitionedTable')
  ) {
    findings.issue(target, 'relation', 'unsupportedSemantics')
  } else if (!desired) {
    findings.difference(target, 'relation', 'extra')
  } else if (observed.table.state !== 'present') {
    findings.issue(target, 'relation', 'incompleteEvidence')
  } else {
    matches.push({ desired, live: observed.table.value })
  }
}

function projectNamespace(
  scope: NamespaceScope,
  catalog: CatalogSnapshot,
  requested: CanonicalRelationRegistry<true>,
  findings: DriftFindings,
  matches: Match[],
): void {
  const { namespace, relations } = scope
  const target = { kind: 'namespace' as const, namespace }
  const same = (other: Namespace) => !compareNamespaces(namespace, other)
  const requestedAll = catalog.request.completeNamespaces.some(same)
  const candidates = catalog.namespaces.items.filter(({ identity }) => same(identity))
  const observed = candidates.at(0)

  if (candidates.length > 1) return findings.issue(target, 'namespace', 'ambiguousMatch')

  if (scope.complete && !requestedAll)
    return findings.issue(target, 'namespace', 'incompleteEvidence')

  const covered = !observed || coversRelations(observed, requestedAll)

  if (observed?.relations.items.some(({ identity }) => !same(identity.namespace)))
    return findings.issue(target, 'namespace', 'incompleteEvidence')

  if (!covered) {
    findings.issue(target, 'namespace', 'incompleteEvidence')

    if (observed.relations.coverage.state !== 'partial') return
  }

  if (observed) observeRelations(scope, observed)

  const absenceKnown = covered && catalog.namespaces.coverage.state === 'complete'
  let required = scope.complete
  for (const entry of relations.values()) {
    if (!requestedAll && !requested.has(entry.identity)) {
      findings.issue(
        { kind: 'relation', relation: entry.identity },
        'relation',
        'incompleteEvidence',
      )

      continue
    }

    if (entry.desired) required = true

    if (entry.observed || absenceKnown) projectRelation(entry, findings, matches)
  }

  if (!observed && required && absenceKnown)
    findings.difference(target, 'namespace', 'missing')
}

/** Prove scope and coverage before interpreting missing catalog rows as absences. */
function projectDriftScope(
  baseline: DesiredSchemaSnapshot,
  catalog: CatalogSnapshot,
  identities: CanonicalRelationIdentityModule,
  findings: DriftFindings,
): readonly Match[] {
  const scopes = baselineScopes(baseline)

  if (catalog.namespaces.coverage.state !== 'complete') {
    const affected = scopes.map(({ namespace }) => namespace)

    if (!affected.length) affected.push(identities.resolveNamespace())

    for (const namespace of affected)
      findings.issue({ kind: 'namespace', namespace }, 'namespace', 'incompleteEvidence')

    if (catalog.namespaces.coverage.state !== 'partial') return []
  }

  const matches: Match[] = []
  const requested = identities.createRegistry<true>()
  for (const { identity } of catalog.request.relations) requested.set(identity, true)
  for (const identity of catalog.request.absentRelations) requested.set(identity, true)
  for (const scope of scopes)
    projectNamespace(scope, catalog, requested, findings, matches)

  return matches
}

export { driftCatalogRequest, projectDriftScope }
