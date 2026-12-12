import { createHash } from 'node:crypto'
import { nullable, pipe, string } from 'valibot'
import { expect, it } from 'vitest'

import type { MigrationReviewEntry, MigrationReviewInput } from '@/index'
import {
  SchemaError,
  column,
  compareDesiredSchemas,
  createDesiredSchemaSnapshot,
  defineTable,
  generateMigrationReview,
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

const initial = { kind: 'initial' } as const

function previous(entries: readonly MigrationReviewEntry[], expectedHead?: string) {
  return { kind: 'previous', entries, expectedHead } as const
}

function generate(input: MigrationReviewInput) {
  const result = generateMigrationReview(input)

  if (result.kind !== 'generated') throw new Error('Expected a new review entry')

  return result
}

function verify(entries: readonly MigrationReviewEntry[], expectedHead?: string) {
  return generateMigrationReview({
    current: { ...postgres, schemas: [More] },
    baseline: previous(entries, expectedHead),
  })
}

it.each([postgres, sqlite])(
  'should reproduce exact $dialect bytes and verify each predecessor from stored text',
  (context) => {
    const from = { ...context, schemas: [Other, Users] }
    const current = { ...context, schemas: [More, Other] }
    const left = createDesiredSchemaSnapshot(from)
    const right = createDesiredSchemaSnapshot(current)
    const first = generate({ current: from, baseline: initial })
    const second = generate({ current, baseline: previous([first.entry]) })

    expect(first.sequence).toBe(1)
    expect(first.entry.snapshot).toBe(serializeDesiredSchemaSnapshot(left))

    expect(
      generate({ current: { ...context, schemas: [Users, Other] }, baseline: initial }),
    ).toEqual(first)

    expect(first.checksum).toBe(checksum(first.entry.artifact))
    expect(second.sequence).toBe(2)
    expect(second.entry.snapshot).toBe(serializeDesiredSchemaSnapshot(right))

    expect(second.entry.artifact).toBe(
      JSON.stringify(
        {
          formatVersion: 1,
          reviewOnly: true,
          sequence: 2,
          previousChecksum: checksum(first.entry.artifact),
          previousSnapshotChecksum: checksum(first.entry.snapshot),
          snapshotChecksum: checksum(second.entry.snapshot),
          renames: [],
          differences: compareDesiredSchemas(left, right).differences,
        },
        null,
        2,
      ),
    )

    const baseline = previous([first.entry, second.entry], second.checksum)
    expect(generateMigrationReview({ current, baseline })).toEqual({
      kind: 'unchanged',
      checksum: checksum(second.entry.artifact),
    })
  },
)

it('should describe the full initial declaration including ownership', () => {
  const current = {
    ...postgres,
    schemas: [Users],
    migrationOwnership: [{ kind: 'completeNamespace' } as const],
  }

  const { entry } = generate({ current, baseline: initial })
  const { tables, ownership } = createDesiredSchemaSnapshot(current)
  expect(JSON.parse(entry.artifact)).toEqual({
    formatVersion: 1,
    reviewOnly: true,
    sequence: 1,
    previousChecksum: null,
    previousSnapshotChecksum: null,
    snapshotChecksum: checksum(entry.snapshot),
    renames: [],
    differences: [
      {
        target: { kind: 'namespace', namespace: ownership.completeNamespaces[0] },
        property: 'ownership',
        kind: 'changed',
        before: null,
        after: 'completeNamespace',
      },
      {
        target: { kind: 'relation', relation: tables[0].identity },
        property: 'relation',
        kind: 'added',
        before: null,
        after: tables[0],
      },
    ],
  })
})

it('should generate an explicitly requested empty baseline exactly once', () => {
  const current = { ...sqlite, schemas: [] }
  const first = generate({ current, baseline: initial })
  expect(JSON.parse(first.entry.artifact)).toMatchObject({ sequence: 1, differences: [] })

  expect(generateMigrationReview({ current, baseline: previous([first.entry]) })).toEqual(
    {
      kind: 'unchanged',
      checksum: first.checksum,
    },
  )
})

function history() {
  const first = generate({
    current: { ...postgres, schemas: [Users] },
    baseline: initial,
  })

  const second = generate({
    current: { ...postgres, schemas: [More] },
    baseline: previous([first.entry]),
  })

  const current = { ...postgres, schemas: [Users, Other] }
  const third = generate({ current, baseline: previous([first.entry, second.entry]) })
  const fork = generate({ current, baseline: previous([first.entry]) })
  return { first, second, third, fork }
}

it('should reject entries with missing or unknown fields', () => {
  const { first } = history()
  const { artifact, snapshot } = first.entry
  for (const entry of [{ artifact }, { snapshot }, { artifact, snapshot, sql: 'extra' }])
    expect(() => verify([entry as typeof first.entry])).toThrow(SchemaError)
})

it('should never fall back to initial generation for a malformed baseline', () => {
  const current = { ...postgres, schemas: [Users] }
  for (const baseline of [undefined, { kind: 'previous' }, { ...initial, entries: [] }]) {
    const input = { current, baseline } as MigrationReviewInput
    expect(() => generateMigrationReview(input)).toThrow(SchemaError)
  }
})

it('should reject missing, duplicated, reordered and spliced entries', () => {
  const { first, second, third, fork } = history()
  const { entry: a } = first
  const { entry: b } = second
  const { entry: c } = third
  expect(verify([a, b, c], third.checksum)).toMatchObject({
    kind: 'generated',
    sequence: 4,
  })

  for (const entries of [[], [b], [a, a], [a, c], [a, c, b], [a, fork.entry, c]])
    expect(() => verify(entries)).toThrow(SchemaError)
})

it('should detect a truncated or replaced valid chain with a trusted head', () => {
  const { first, second, third, fork } = history()
  for (const entries of [
    [first.entry],
    [first.entry, fork.entry],
    [first.entry, second.entry, third.entry],
  ]) {
    expect(() => verify(entries)).not.toThrow()
    expect(() => verify(entries, second.checksum)).toThrow(SchemaError)
  }
})

it('should check the final pair even without a trusted head and sanitize errors', () => {
  const { first, second, fork } = history()
  const { artifact, snapshot } = second.entry
  const altered = [
    artifact + '\n',
    artifact.replace('"formatVersion": 1', '"formatVersion": 2'),
    artifact.replace('"reviewOnly": true', '"reviewOnly": false'),
    artifact.replace(first.checksum, checksum(snapshot)),
    artifact.replace(checksum(first.entry.snapshot), first.checksum),
    artifact.replace('"kind": "added"', '"kind": "removed"'),
    artifact.replace('"renames": []', '"renames": null'),
    artifact.replace('"renames": []', '"renames": [{"sql": "sensitive"}]'),
    '{sensitive',
    artifact.replace('{', '{"sequence": 2,'),
    artifact.replace('{', '{"sql": "sensitive",'),
  ]

  for (const entry of [
    ...altered.map((artifact) => ({ artifact, snapshot })),
    { artifact, snapshot: fork.entry.snapshot },
    { artifact, snapshot: '{sensitive' },
  ]) {
    const result = attemptSync(() => verify([first.entry, entry]))

    if (result.ok) throw new Error('Accepted a modified final entry')

    expect(result.error).toBeInstanceOf(SchemaError)
    expect(String(result.error)).not.toContain('sensitive')
    expect(JSON.stringify(result.error)).not.toContain('sensitive')
  }
})

it('should reject noncanonical snapshots even with recomputed checksums', () => {
  const { first } = history()
  const snapshot = first.entry.snapshot + '\n'
  const artifact = first.entry.artifact.replace(
    checksum(first.entry.snapshot),
    checksum(snapshot),
  )

  expect(() => verify([{ artifact, snapshot }], checksum(artifact))).toThrow(SchemaError)
})

it('should reject incompatible declarations across environments', () => {
  const { first } = history()
  const other = { ...sqlite, schemas: [More] }
  expect(() =>
    generateMigrationReview({ current: other, baseline: previous([first.entry]) }),
  ).toThrow(SchemaError)
})

it('should reject a correctly linked revision with no declared change', () => {
  const { first } = history()
  const { snapshot } = first.entry
  const artifact = JSON.stringify(
    {
      formatVersion: 1,
      reviewOnly: true,
      sequence: 2,
      previousChecksum: first.checksum,
      previousSnapshotChecksum: checksum(snapshot),
      snapshotChecksum: checksum(snapshot),
      renames: [],
      differences: [],
    },
    null,
    2,
  )

  expect(() => verify([first.entry, { artifact, snapshot }], checksum(artifact))).toThrow(
    SchemaError,
  )
})

it('should reject redacted defaults even for declarations with equal checksums', () => {
  function capture(value: string) {
    const token = pipe(string(), column({ databaseDefault: { kind: 'literal', value } }))
    const Secrets = defineTable('secrets', { id: string(), token }, { primaryKey: 'id' })
    return { ...postgres, schemas: [Secrets] }
  }

  const original = capture('sensitive')
  const current = capture('rotated')
  const left = createDesiredSchemaSnapshot(original)
  const snapshot = serializeDesiredSchemaSnapshot(left)
  expect(serializeDesiredSchemaSnapshot(createDesiredSchemaSnapshot(current))).toBe(
    snapshot,
  )

  const { first } = history()
  const empty = createDesiredSchemaSnapshot({ ...postgres, schemas: [] })
  const artifact = JSON.stringify(
    {
      formatVersion: 1,
      reviewOnly: true,
      sequence: 1,
      previousChecksum: null,
      previousSnapshotChecksum: null,
      snapshotChecksum: checksum(snapshot),
      renames: [],
      differences: compareDesiredSchemas(empty, left).differences,
    },
    null,
    2,
  )

  for (const baseline of [
    initial,
    previous([first.entry]),
    previous([{ artifact, snapshot }]),
  ]) {
    const result = attemptSync(() => generateMigrationReview({ current, baseline }))

    if (result.ok) throw new Error('Accepted a redacted declaration')

    expect(result.error).toBeInstanceOf(SchemaError)
    expect(JSON.stringify(result.error)).not.toContain('rotated')
  }
})

const Before = defineTable(
  'users',
  { id: string(), A: nullable(string()), B: string() },
  { primaryKey: 'id' },
)

const After = defineTable(
  'users',
  { id: string(), X: string(), Y: string() },
  { primaryKey: 'id' },
)

function mappingChange(from: string, to: string) {
  return {
    property: 'columnMapping',
    before: { property: from },
    after: { property: to },
  }
}

it.each([postgres, sqlite])(
  'should preserve applied $dialect intent and residual changes in canonical order',
  (context) => {
    const first = generate({
      current: { ...context, schemas: [Before] },
      baseline: initial,
    })

    const current = { ...context, schemas: [After] }
    const baseline = previous([first.entry])
    const relation = createDesiredSchemaSnapshot(current).tables[0].identity
    const x = { relation, from: 'A', to: 'X' }
    const y = { relation, from: 'B', to: 'Y' }
    const intent = context.dialect === 'sqlite' ? { relation, from: 'a', to: 'x' } : x
    const second = generate({ current, baseline, renames: [y, intent, y] })
    expect(second).toEqual(generate({ current, baseline, renames: [x, y] }))

    expect(JSON.parse(second.entry.artifact)).toMatchObject({
      renames: [x, y],
      differences: [
        { kind: 'renamed', before: { spelling: 'A' }, after: { spelling: 'X' } },
        mappingChange('A', 'X'),
        {
          property: 'notNull',
          target: { column: { spelling: 'X' } },
          before: false,
          after: true,
        },
        { kind: 'renamed', before: { spelling: 'B' }, after: { spelling: 'Y' } },
        mappingChange('B', 'Y'),
      ],
    })

    const verified = previous([first.entry, second.entry])
    expect(
      generateMigrationReview({ current, baseline: verified, renames: [x, y] }),
    ).toEqual({
      kind: 'unchanged',
      checksum: second.checksum,
    })

    expect(() =>
      generateMigrationReview({
        current,
        baseline: verified,
        renames: [{ ...x, to: 'missing' }],
      }),
    ).toThrow(SchemaError)
  },
)

it('should leave removals and additions separate without explicit rename intent', () => {
  const first = generate({
    current: { ...postgres, schemas: [Before] },
    baseline: initial,
  })

  const plain = generate({
    current: { ...postgres, schemas: [After] },
    baseline: previous([first.entry]),
  })

  expect(JSON.parse(plain.entry.artifact)).toMatchObject({
    renames: [],
    differences: [
      { kind: 'removed' },
      { kind: 'removed' },
      { kind: 'added' },
      { kind: 'added' },
    ],
  })
})

it('should omit inactive intent on fresh tables and satisfied destinations', () => {
  const current = { ...postgres, schemas: [More] }
  const relation = createDesiredSchemaSnapshot(current).tables[0].identity
  const renames = [{ relation, from: 'legacy_name', to: 'name' }]
  const first = generate({ current, baseline: initial })
  expect(generate({ current, baseline: initial, renames })).toEqual(first)
  const input = {
    current: { ...current, schemas: [More, Other] },
    baseline: previous([first.entry]),
  }

  expect(generate({ ...input, renames })).toEqual(generate(input))
})

it('should recompute the last changes from canonical applied rename intent', () => {
  const first = generate({ current: { ...sqlite, schemas: [Before] }, baseline: initial })
  const current = { ...sqlite, schemas: [After] }
  const relation = createDesiredSchemaSnapshot(current).tables[0].identity
  const { entry } = generate({
    current,
    baseline: previous([first.entry]),
    renames: [{ relation, from: 'A', to: 'X' }],
  })

  for (const artifact of [
    entry.artifact.replace('"from": "A"', '"from": "B"'),
    entry.artifact.replace('"from": "A"', '"from": "a"'),
    entry.artifact.replace('"before": false', '"before": true'),
  ]) {
    const baseline = previous([first.entry, { ...entry, artifact }], checksum(artifact))
    expect(() => generateMigrationReview({ current, baseline })).toThrow(SchemaError)
  }
})
