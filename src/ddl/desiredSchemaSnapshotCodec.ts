import { createHash } from 'node:crypto'
import {
  array,
  boolean,
  literal,
  nullable,
  picklist,
  safeParse,
  strictObject,
  string,
  variant,
} from 'valibot'

import type { Dialect } from '@/dialects'
import { resolveDialect } from '@/dialects'
import type { NamespaceContext } from '@/migrations/canonicalRelationIdentity'
import { SchemaError, isErrorTag } from '@/utils/error'

import type { DesiredSchemaSnapshot } from './desiredSchemaSnapshotTypes'
import { canonicalSnapshot } from './desiredSchemaSnapshotValidation'

// Strict objects rebuild each record in wire order and discard caller prototypes.
// Never forward decoder issues or native parsing errors, which may contain literals.
const role = picklist(['catalog', 'database', 'schema'])
const namespace = array(strictObject({ role, spelling: string() }))
const namespaceContext = strictObject({ writableDefault: namespace })
const identifier = strictObject({ spelling: string(), comparisonKey: string() })
const resolvedNamespace = array(strictObject({ role, identifier }))
const relation = strictObject({ namespace: resolvedNamespace, relation: identifier })
const action = picklist(['cascade', 'restrict', 'no action', 'set null', 'set default'])
const databaseDefault = variant('kind', [
  strictObject({ kind: literal('none') }),
  strictObject({ kind: literal('null') }),
  strictObject({
    kind: literal('portableExpression'),
    expression: picklist(['currentTimestamp', 'currentTime', 'currentDate']),
  }),
  strictObject({ kind: literal('redacted'), comparison: literal('unavailable') }),
])

const column = strictObject({
  property: string(),
  identifier,
  dataType: string(),
  notNull: boolean(),
  unique: boolean(),
  generation: nullable(picklist(['always', 'byDefault', 'autoIncrement'])),
  databaseDefault,
  reference: nullable(
    strictObject({
      relation,
      column: identifier,
      onDelete: action,
      onUpdate: action,
    }),
  ),
})

const index = strictObject({
  name: identifier,
  origin: picklist(['explicit', 'generated']),
  columns: array(identifier),
  unique: boolean(),
})

const snapshotV1 = strictObject({
  formatVersion: literal(1),
  dialect: string(),
  profile: strictObject({
    identityAdapter: string(),
    namespaceContext,
    registrationDefault: nullable(namespace),
  }),
  ownership: strictObject({
    completeNamespaces: array(resolvedNamespace),
    absentRelations: array(relation),
  }),
  tables: array(
    strictObject({
      identity: relation,
      shape: picklist(['complete', 'additive']),
      columns: array(column),
      primaryKey: array(identifier),
      indexes: array(index),
    }),
  ),
})

/** Rejects incomplete writable context before invoking adapter identity operations. */
function validateSnapshotNamespaceContext(
  dialect: Dialect,
  context: NamespaceContext,
): void {
  const result = safeParse(namespaceContext, context, { abortEarly: true })

  if (
    !result.success ||
    !dialect.identity.supportsSnapshotNamespace?.(result.output.writableDefault)
  )
    throw new SchemaError({
      message: 'Invalid desired schema snapshot namespace context',
    })

  for (const segment of result.output.writableDefault)
    dialect.naming.validate(segment.spelling, 'writable namespace')
}

/** Freezes only newly decoded records, whose nesting depth is bounded by the schema. */
function freezeSnapshot<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) freezeSnapshot(child)
    Object.freeze(value)
  }

  return value
}

/** The dialect registry is the authority for supported connector IDs. */
function snapshotDialect(id: string): Dialect {
  try {
    return resolveDialect(id as DesiredSchemaSnapshot['dialect'])
  } catch (cause) {
    if (!isErrorTag(cause, 'SchemaError')) throw cause

    throw new SchemaError({ message: 'Unsupported desired schema snapshot dialect' })
  }
}

function unsupportedSnapshotVersion(input: unknown): boolean {
  return (
    typeof input === 'object' &&
    input !== null &&
    'formatVersion' in input &&
    typeof input.formatVersion === 'number' &&
    input.formatVersion !== 1
  )
}

/** Validates both created and decoded snapshots before exposing or hashing any data. */
function validateDesiredSchemaSnapshot(input: unknown): DesiredSchemaSnapshot {
  if (unsupportedSnapshotVersion(input))
    throw new SchemaError({
      message: 'Unsupported desired schema snapshot format version',
    })

  const parsed = safeParse(snapshotV1, input, { abortEarly: true })

  if (!parsed.success)
    throw new SchemaError({ message: 'Malformed desired schema snapshot' })

  const snapshot = parsed.output
  const dialect = snapshotDialect(snapshot.dialect)

  if (snapshot.profile.identityAdapter !== dialect.identity.id)
    throw new SchemaError({
      message: 'Incompatible desired schema snapshot identity adapter',
    })

  try {
    validateSnapshotNamespaceContext(dialect, snapshot.profile.namespaceContext)
    return freezeSnapshot(
      canonicalSnapshot(
        { ...snapshot, dialect: snapshot.dialect as DesiredSchemaSnapshot['dialect'] },
        dialect,
      ),
    )
  } catch (cause) {
    if (
      !isErrorTag(cause, 'SchemaError') &&
      !(isErrorTag(cause, 'MigrationError') && !cause.defect)
    )
      throw cause

    throw new SchemaError({ message: 'Invalid desired schema snapshot semantics' })
  }
}

/** Produces the v1 canonical JSON text for UTF-8 storage without a trailing newline. */
function serializeDesiredSchemaSnapshot(snapshot: DesiredSchemaSnapshot): string {
  return JSON.stringify(validateDesiredSchemaSnapshot(snapshot))
}

/** Decodes only canonical files, detecting duplicate keys and altered field order. */
function parseDesiredSchemaSnapshot(text: string): DesiredSchemaSnapshot {
  if (typeof text !== 'string')
    throw new SchemaError({ message: 'Expected desired schema snapshot text' })

  let input: unknown
  try {
    input = JSON.parse(text)
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause

    throw new SchemaError({ message: 'Malformed desired schema snapshot JSON' })
  }

  const snapshot = validateDesiredSchemaSnapshot(input)

  if (JSON.stringify(snapshot) !== text)
    throw new SchemaError({ message: 'Noncanonical desired schema snapshot encoding' })

  return snapshot
}

/** Hashes canonical redacted bytes. A match cannot establish unavailable evidence. */
function desiredSchemaChecksum(snapshot: DesiredSchemaSnapshot): string {
  return createHash('sha256')
    .update(serializeDesiredSchemaSnapshot(snapshot), 'utf8')
    .digest('hex')
}

export {
  identifier,
  relation,
  resolvedNamespace,
  databaseDefault,
  action,
  unsupportedSnapshotVersion,
  validateSnapshotNamespaceContext,
  validateDesiredSchemaSnapshot,
  serializeDesiredSchemaSnapshot,
  parseDesiredSchemaSnapshot,
  desiredSchemaChecksum,
}
