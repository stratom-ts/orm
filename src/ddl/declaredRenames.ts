import { array, safeParse, strictObject, string } from 'valibot'

import { resolveDialect } from '@/dialects'
import type {
  CanonicalIdentifier,
  CanonicalRelationIdentity,
  CanonicalRelationIdentityModule,
} from '@/migrations/canonicalRelationIdentity'
import { SchemaError, isErrorTag } from '@/utils/error'

import type { DesiredSchemaRename } from './declaredChangesTypes'
import { relation as snapshotRelation } from './desiredSchemaSnapshotCodec'
import type {
  DesiredSchemaSnapshot,
  DesiredSchemaSnapshotTable,
} from './desiredSchemaSnapshotTypes'
import type { ColumnMapping } from './renameColumn'
import { independentRenames } from './renameColumn'

const renameList = array(
  strictObject({ relation: snapshotRelation, from: string(), to: string() }),
)

function invalidRename(): never {
  throw new SchemaError({ message: 'Invalid desired schema column rename' })
}

function member(table: DesiredSchemaSnapshotTable, key: CanonicalIdentifier) {
  return table.columns.find(
    ({ identifier }) => identifier.comparisonKey === key.comparisonKey,
  )?.identifier
}

/** Recompute caller-supplied comparison keys before looking up a registered target. */
function normalize(
  { relation, from, to }: DesiredSchemaRename,
  current: DesiredSchemaSnapshot,
  identities: CanonicalRelationIdentityModule,
): ColumnMapping {
  const resolved = identities.resolve({
    relation: relation.relation.spelling,
    namespace: relation.namespace.map(({ role, identifier }) => ({
      role,
      spelling: identifier.spelling,
    })),
  })

  if (!identities.equals(relation, resolved)) invalidRename()

  const table = current.tables.find(({ identity }) =>
    identities.equals(identity, resolved),
  )

  if (!table) invalidRename()

  const { naming } = resolveDialect(current.dialect)
  naming.validate(from, 'rename source column')
  naming.validate(to, 'rename destination column')
  const source = identities.member('column', from)
  const destination = member(table, identities.member('column', to))

  if (!destination || member(table, source)) invalidRename()

  return {
    target: { kind: 'column', relation: table.identity, column: destination },
    from: source,
  }
}

/** A new table or an already declared destination needs no structural projection. */
function activeMappings(
  previous: DesiredSchemaSnapshot,
  current: DesiredSchemaSnapshot,
  renames: readonly DesiredSchemaRename[],
  identities: CanonicalRelationIdentityModule,
): ColumnMapping[] {
  const parsed = safeParse(renameList, renames, { abortEarly: true })

  if (!parsed.success) invalidRename()

  const intents = independentRenames(
    parsed.output.map((intent) => normalize(intent, current, identities)),
    identities,
  )

  const applied: ColumnMapping[] = []
  for (const { target, from } of intents) {
    const table = previous.tables.find(({ identity }) =>
      identities.equals(identity, target.relation),
    )

    if (!table) continue

    const source = member(table, from)
    const destination = member(table, target.column)

    if (Boolean(source) === Boolean(destination)) invalidRename()
    if (source) applied.push({ target, from: source })
  }

  return applied
}

/** Keep original application properties and object names for residual comparisons. */
function projectTables(
  previous: DesiredSchemaSnapshot,
  applied: readonly ColumnMapping[],
  identities: CanonicalRelationIdentityModule,
): readonly DesiredSchemaSnapshotTable[] {
  if (!applied.length) return previous.tables

  const project = (relation: CanonicalRelationIdentity, key: CanonicalIdentifier) =>
    applied.find(
      ({ target, from }) =>
        identities.equals(target.relation, relation) &&
        from.comparisonKey === key.comparisonKey,
    )?.target.column ?? key

  return previous.tables.map((table) => {
    const local = (key: CanonicalIdentifier) => project(table.identity, key)
    return {
      ...table,
      primaryKey: table.primaryKey.map(local),
      indexes: table.indexes.map((index) => ({
        ...index,
        columns: index.columns.map(local),
      })),
      columns: table.columns.map(({ identifier, reference, ...column }) => ({
        ...column,
        identifier: local(identifier),
        reference: reference && {
          ...reference,
          column: project(reference.relation, reference.column),
        },
      })),
    }
  })
}

/**
 * Resolve explicit intent only against declarations. Live dependency checks remain
 * separate.
 */
export function projectDeclaredRenames(
  previous: DesiredSchemaSnapshot,
  current: DesiredSchemaSnapshot,
  renames: readonly DesiredSchemaRename[],
  identities: CanonicalRelationIdentityModule,
): { tables: readonly DesiredSchemaSnapshotTable[]; applied: readonly ColumnMapping[] } {
  let applied: ColumnMapping[]
  try {
    applied = activeMappings(previous, current, renames, identities)
  } catch (cause) {
    if (
      isErrorTag(cause, 'SchemaError') ||
      (isErrorTag(cause, 'MigrationError') && !cause.defect)
    )
      invalidRename()

    throw cause
  }

  return { tables: projectTables(previous, applied, identities), applied }
}
