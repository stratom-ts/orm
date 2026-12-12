import { createHash } from 'node:crypto'
import { pipe, string } from 'valibot'
import { expect, it } from 'vitest'

import { createReviewEntry, verifyReviewEntries } from '@/ddl/migrationReviewArtifact'
import {
  SchemaError,
  column,
  createDesiredSchemaSnapshot,
  defineTable,
  serializeDesiredSchemaSnapshot,
} from '@/index'
import { attemptSync } from '@/utils/error'

const postgres = {
  dialect: 'postgresql',
  namespaceContext: {
    writableDefault: [
      { role: 'database', spelling: 'shop' },
      { role: 'schema', spelling: 'app' },
    ],
  },
} as const

const sqlite = {
  dialect: 'sqlite',
  namespaceContext: { writableDefault: [{ role: 'database', spelling: 'main' }] },
} as const

const Users = defineTable('users', { id: string() }, { primaryKey: 'id' })
const More = defineTable('users', { id: string(), name: string() }, { primaryKey: 'id' })
const Other = defineTable('É."Other', { id: string() }, { primaryKey: 'id' })

function checksum(text: string) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function initialEntry(snapshot: string) {
  const artifact = JSON.stringify(
    {
      formatVersion: 1,
      reviewOnly: true,
      sequence: 1,
      previousChecksum: null,
      previousSnapshotChecksum: null,
      snapshotChecksum: checksum(snapshot),
    },
    null,
    2,
  )

  return { artifact, snapshot }
}

it.each([postgres, sqlite])(
  'should reproduce exact $dialect bytes and verify each predecessor from stored text',
  (context) => {
    const initial = createDesiredSchemaSnapshot({ ...context, schemas: [Other, Users] })
    const reordered = createDesiredSchemaSnapshot({ ...context, schemas: [Users, Other] })
    const current = createDesiredSchemaSnapshot({ ...context, schemas: [More, Other] })
    const first = createReviewEntry(initial)
    const second = createReviewEntry(current, first.head)

    expect(first.entry).toEqual(initialEntry(serializeDesiredSchemaSnapshot(initial)))
    expect(createReviewEntry(reordered)).toEqual(first)
    expect(first.head.checksum).toBe(checksum(first.entry.artifact))
    expect(second.entry.snapshot).toBe(serializeDesiredSchemaSnapshot(current))

    expect(second.entry.artifact).toBe(
      JSON.stringify(
        {
          formatVersion: 1,
          reviewOnly: true,
          sequence: 2,
          previousChecksum: checksum(first.entry.artifact),
          previousSnapshotChecksum: checksum(first.entry.snapshot),
          snapshotChecksum: checksum(second.entry.snapshot),
        },
        null,
        2,
      ),
    )

    const head = verifyReviewEntries([first.entry, second.entry], second.head.checksum)
    expect(head).toEqual({
      sequence: 2,
      checksum: checksum(second.entry.artifact),
      snapshot: current,
    })

    expect(createReviewEntry(current, verifyReviewEntries([first.entry]))).toEqual(second)
  },
)

function history() {
  const first = createReviewEntry(
    createDesiredSchemaSnapshot({ ...postgres, schemas: [Users] }),
  )

  const second = createReviewEntry(
    createDesiredSchemaSnapshot({ ...postgres, schemas: [More] }),
    first.head,
  )

  const added = createDesiredSchemaSnapshot({ ...postgres, schemas: [Users, Other] })
  const third = createReviewEntry(added, second.head)
  const fork = createReviewEntry(added, first.head)
  return { first, second, third, fork }
}

it('should reject entries with missing or unknown fields', () => {
  const { first } = history()
  const { artifact, snapshot } = first.entry
  for (const entry of [{ artifact }, { snapshot }, { artifact, snapshot, sql: 'extra' }])
    expect(() => verifyReviewEntries([entry as typeof first.entry])).toThrow(SchemaError)
})

it('should reject missing, duplicated, reordered and spliced entries', () => {
  const { first, second, third, fork } = history()
  const { entry: a } = first
  const { entry: b } = second
  const { entry: c } = third
  expect(verifyReviewEntries([a, b, c])).toEqual(third.head)
  for (const entries of [[], [b], [a, a], [a, c], [a, c, b], [a, fork.entry, c]])
    expect(() => verifyReviewEntries(entries)).toThrow(SchemaError)
})

it('should detect a truncated or replaced valid chain with a trusted head', () => {
  const { first, second, third, fork } = history()
  for (const entries of [
    [first.entry],
    [first.entry, fork.entry],
    [first.entry, second.entry, third.entry],
  ]) {
    expect(() => verifyReviewEntries(entries)).not.toThrow()
    expect(() => verifyReviewEntries(entries, second.head.checksum)).toThrow(SchemaError)
  }
})

it('should check the final pair even without a trusted head and sanitize errors', () => {
  const { first, second, fork } = history()
  const { artifact, snapshot } = second.entry
  const altered = [
    artifact + '\n',
    artifact.replace('"formatVersion": 1', '"formatVersion": 2'),
    artifact.replace('"reviewOnly": true', '"reviewOnly": false'),
    artifact.replace(first.head.checksum, checksum(snapshot)),
    artifact.replace(checksum(first.entry.snapshot), first.head.checksum),
    artifact.replace('{', '{"sequence": 2,'),
    artifact.replace('{', '{"sql": "sensitive",'),
  ]

  for (const entry of [
    ...altered.map((artifact) => ({ artifact, snapshot })),
    { artifact, snapshot: fork.entry.snapshot },
    { artifact, snapshot: '{sensitive' },
  ]) {
    const result = attemptSync(() => verifyReviewEntries([first.entry, entry]))

    if (result.ok) throw new Error('Accepted a modified final entry')

    expect(result.error).toBeInstanceOf(SchemaError)
    expect(String(result.error)).not.toContain('sensitive')
    expect(JSON.stringify(result.error)).not.toContain('sensitive')
  }
})

it('should reject noncanonical snapshots even with recomputed checksums', () => {
  const { first } = history()
  const altered = initialEntry(first.entry.snapshot + '\n')
  expect(() => verifyReviewEntries([altered], checksum(altered.artifact))).toThrow(
    SchemaError,
  )
})

it('should reject incompatible declarations across environments', () => {
  const { first } = history()
  const other = createDesiredSchemaSnapshot({ ...sqlite, schemas: [More] })
  expect(() => createReviewEntry(other, first.head)).toThrow(SchemaError)
})

it('should reject redacted defaults even for declarations with equal checksums', () => {
  function capture(value: string) {
    const token = pipe(string(), column({ databaseDefault: { kind: 'literal', value } }))
    const Secrets = defineTable('secrets', { id: string(), token }, { primaryKey: 'id' })
    return createDesiredSchemaSnapshot({ ...postgres, schemas: [Secrets] })
  }

  const snapshot = capture('sensitive')
  const rotated = capture('rotated')
  const entry = initialEntry(serializeDesiredSchemaSnapshot(snapshot))
  const previous = { sequence: 1, checksum: checksum(entry.artifact), snapshot }
  expect(serializeDesiredSchemaSnapshot(rotated)).toBe(entry.snapshot)
  expect(() => createReviewEntry(snapshot)).toThrow(SchemaError)
  expect(() => createReviewEntry(rotated, previous)).toThrow(SchemaError)
  expect(() => verifyReviewEntries([entry])).toThrow(SchemaError)
})
