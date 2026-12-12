import { createHash } from 'node:crypto'
import {
  array,
  custom,
  literal,
  object,
  optional,
  safeParse,
  strictObject,
  string,
  variant,
} from 'valibot'

import { SchemaError } from '@/utils/error'

import { compareDesiredSchemas } from './declaredChanges'
import type { DesiredSchemaRename } from './declaredChangesTypes'
import { createDesiredSchemaSnapshot } from './desiredSchemaSnapshot'
import {
  desiredSchemaChecksum,
  parseDesiredSchemaSnapshot,
  serializeDesiredSchemaSnapshot,
} from './desiredSchemaSnapshotCodec'
import type {
  DesiredSchemaSnapshot,
  DesiredSchemaSnapshotOptions,
} from './desiredSchemaSnapshotTypes'

/** Exact UTF-8 text of a review artifact and its companion desired schema. */
type MigrationReviewEntry = Readonly<{ artifact: string; snapshot: string }>

/** Starting a new sequence is explicit. Missing files never select initial generation. */
type MigrationReviewInput = Readonly<{
  current: DesiredSchemaSnapshotOptions
  baseline:
    | Readonly<{ kind: 'initial' }>
    | Readonly<{
        kind: 'previous'
        entries: readonly MigrationReviewEntry[]
        expectedHead?: string
      }>
  renames?: readonly DesiredSchemaRename[]
}>

/** An unchanged declaration retains the verified head and emits no files. */
type MigrationReviewResult =
  | Readonly<{ kind: 'unchanged'; checksum: string }>
  | Readonly<{
      kind: 'generated'
      sequence: number
      checksum: string
      entry: MigrationReviewEntry
    }>

/** Derived from generated or verified bytes, never read from an artifact. */
type MigrationReviewHead = Readonly<{
  sequence: number
  checksum: string
  snapshot: DesiredSchemaSnapshot
}>

const reviewEntry = strictObject({ artifact: string(), snapshot: string() })

// The snapshot and comparison boundaries validate the nested registrations and intent.
const renameArray = custom<readonly DesiredSchemaRename[]>(Array.isArray)
const storedIntent = object({ renames: renameArray })
const reviewInput = strictObject({
  current: custom<DesiredSchemaSnapshotOptions>(
    (input) => typeof input === 'object' && input !== null,
  ),
  baseline: variant('kind', [
    strictObject({ kind: literal('initial') }),
    strictObject({
      kind: literal('previous'),
      entries: array(reviewEntry),
      expectedHead: optional(string()),
    }),
  ]),
  renames: optional(renameArray),
})

/** Only explicit initial generation compares against an empty declaration. */
function prepareReview(
  snapshot: DesiredSchemaSnapshot,
  previous?: MigrationReviewHead,
  renames?: readonly DesiredSchemaRename[],
) {
  const before = previous?.snapshot ?? {
    ...snapshot,
    ownership: { completeNamespaces: [], absentRelations: [] },
    tables: [],
  }

  const comparison = compareDesiredSchemas(before, snapshot, { renames })

  if (comparison.status !== 'complete')
    throw new SchemaError({
      message: `Migration review comparison ${comparison.status} (${comparison.issues[0].code})`,
    })

  const { differences } = comparison

  if (previous && !differences.length) return { head: previous, entry: null }

  const applied = differences
    .filter((difference) => difference.kind === 'renamed')
    .map(({ target, before, after }) => ({
      relation: target.relation,
      from: before.spelling,
      to: after.spelling,
    }))

  const sequence = (previous?.sequence ?? 0) + 1
  const artifact = JSON.stringify(
    {
      formatVersion: 1,
      reviewOnly: true,
      sequence,
      previousChecksum: previous?.checksum ?? null,
      previousSnapshotChecksum: previous
        ? desiredSchemaChecksum(previous.snapshot)
        : null,
      snapshotChecksum: desiredSchemaChecksum(snapshot),
      renames: applied,
      differences,
    },
    null,
    2,
  )

  const checksum = createHash('sha256').update(artifact, 'utf8').digest('hex')

  return {
    entry: { artifact, snapshot: serializeDesiredSchemaSnapshot(snapshot) },
    head: { sequence, checksum, snapshot },
  }
}

/** The comparator validates the intent. All other fields are recomputed from scratch. */
function storedRenames(text: string): readonly DesiredSchemaRename[] {
  let input: unknown
  try {
    input = JSON.parse(text)
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause

    throw new SchemaError({ message: 'Malformed migration review artifact JSON' })
  }

  const parsed = safeParse(storedIntent, input)

  if (!parsed.success)
    throw new SchemaError({ message: 'Invalid migration review artifact' })

  return parsed.output.renames
}

/**
 * Rebuild every artifact, including the last. Only a separately trusted head can
 * detect a consistent replacement chain or the removal of a valid suffix.
 */
function verifyReviewEntries(
  entries: readonly MigrationReviewEntry[],
  expectedHead?: string,
): MigrationReviewHead {
  let head: MigrationReviewHead | undefined

  for (const [index, entry] of entries.entries()) {
    const snapshot = parseDesiredSchemaSnapshot(entry.snapshot)
    const expected = prepareReview(snapshot, head, storedRenames(entry.artifact))

    if (!expected.entry || entry.artifact !== expected.entry.artifact)
      throw new SchemaError({
        message: `Migration review artifact does not match entry ${index + 1}`,
      })

    head = expected.head
  }

  if (!head) throw new SchemaError({ message: 'Missing migration review baseline' })

  if (expectedHead !== undefined && head.checksum !== expectedHead)
    throw new SchemaError({ message: 'Migration review head checksum mismatch' })

  return head
}

/** Verify checked-in pairs and review the current declarations without a database. */
function generateMigrationReview(input: MigrationReviewInput): MigrationReviewResult {
  const parsed = safeParse(reviewInput, input, { abortEarly: true })

  if (!parsed.success)
    throw new SchemaError({ message: 'Invalid migration review input or baseline' })

  const { baseline, current, renames } = parsed.output
  const previous =
    baseline.kind === 'previous'
      ? verifyReviewEntries(baseline.entries, baseline.expectedHead)
      : undefined

  const { entry, head } = prepareReview(
    createDesiredSchemaSnapshot(current),
    previous,
    renames,
  )

  const { sequence, checksum } = head

  return entry
    ? { kind: 'generated', sequence, checksum, entry }
    : { kind: 'unchanged', checksum }
}

export type { MigrationReviewEntry, MigrationReviewInput, MigrationReviewResult }
export { generateMigrationReview }
