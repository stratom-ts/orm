import { createHash } from 'node:crypto'
import { safeParse, strictObject, string } from 'valibot'

import { SchemaError } from '@/utils/error'

import { checkDesiredSchemaCompatibility } from './desiredSchemaCompatibility'
import {
  desiredSchemaChecksum,
  parseDesiredSchemaSnapshot,
  serializeDesiredSchemaSnapshot,
} from './desiredSchemaSnapshotCodec'
import type { DesiredSchemaSnapshot } from './desiredSchemaSnapshotTypes'

/** Exact UTF-8 text of a review artifact and its companion desired schema. */
type MigrationReviewEntry = Readonly<{ artifact: string; snapshot: string }>

/** Derived from generated or verified bytes, never read from an artifact. */
type MigrationReviewHead = Readonly<{
  sequence: number
  checksum: string
  snapshot: DesiredSchemaSnapshot
}>

const reviewEntry = strictObject({ artifact: string(), snapshot: string() })

/** Initial capture must also reject defaults that cannot be compared later. */
function createReviewEntry(
  snapshot: DesiredSchemaSnapshot,
  previous?: MigrationReviewHead,
): { entry: MigrationReviewEntry; head: MigrationReviewHead } {
  const compatibility = checkDesiredSchemaCompatibility(
    previous?.snapshot ?? snapshot,
    snapshot,
  )

  if (compatibility.comparison === 'unavailable')
    throw new SchemaError({
      message: `Migration review comparison unavailable (${compatibility.reasons.join(', ')})`,
    })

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

/**
 * Rebuild every artifact, including the last. Only a separately trusted head can
 * detect a consistent replacement chain or the removal of a valid suffix.
 */
function verifyReviewEntries(
  entries: readonly MigrationReviewEntry[],
  expectedHead?: string,
): MigrationReviewHead {
  if (!Array.isArray(entries))
    throw new SchemaError({ message: 'Expected an ordered migration review chain' })

  let head: MigrationReviewHead | undefined

  for (const [index, entry] of entries.entries()) {
    const parsed = safeParse(reviewEntry, entry, { abortEarly: true })

    if (!parsed.success)
      throw new SchemaError({ message: `Invalid migration review entry ${index + 1}` })

    const snapshot = parseDesiredSchemaSnapshot(parsed.output.snapshot)
    const expected = createReviewEntry(snapshot, head)

    if (parsed.output.artifact !== expected.entry.artifact)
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

export type { MigrationReviewEntry, MigrationReviewHead }
export { createReviewEntry, verifyReviewEntries }
