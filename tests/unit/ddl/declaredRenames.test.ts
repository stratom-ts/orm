import { nullable, string } from 'valibot'
import { expect, it } from 'vitest'

import type { DesiredSchemaRename } from '@/index'
import {
  compareDesiredSchemas,
  createDesiredSchemaSnapshot,
  defineTable,
  reference,
  serializeDesiredSchemaSnapshot,
} from '@/index'
import { attemptSync } from '@/utils/error'

const postgres = {
  dialect: 'postgresql',
  namespaceContext: {
    writableDefault: [
      { role: 'database', spelling: 'test' },
      { role: 'schema', spelling: 'app' },
    ],
  },
} as const

const sqlite = {
  dialect: 'sqlite',
  namespaceContext: { writableDefault: [{ role: 'database', spelling: 'main' }] },
} as const

it.each([postgres, sqlite] as const)(
  'should project only explicit $dialect renames across keys, indexes and both sides of references',
  (context) => {
    const Parent = defineTable('parents', { key: string() }, { primaryKey: 'key' })
    const Child = defineTable(
      'children',
      { key: reference(Parent, 'key'), id: string() },
      {
        primaryKey: ['key', 'id'],
        indexes: [{ columns: ['key'] }, { name: 'fixed', columns: ['id', 'key'] }],
      },
    )

    const capture = (name: string) =>
      createDesiredSchemaSnapshot({
        ...context,
        schemas: [Parent, Child],
        naming: { columns: ({ column }) => (column === 'key' ? name : column) },
      })

    const from = 'Old."key'
    const to = 'New."key'
    const previous = capture(from)
    const current = capture(to)
    const original = serializeDesiredSchemaSnapshot(previous)
    const [child, parent] = current.tables.map(({ identity }) => ({
      relation: identity,
      from,
      to,
    }))

    const result = compareDesiredSchemas(previous, current, {
      renames: [parent, child, parent],
    })

    expect(result).toEqual(
      compareDesiredSchemas(previous, current, { renames: [child, parent] }),
    )

    expect(serializeDesiredSchemaSnapshot(previous)).toBe(original)
    expect(result.status).toBe('complete')

    expect(result.differences.filter((d) => d.property !== 'columnMapping')).toEqual(
      current.tables.map((table, i) => ({
        property: 'column',
        kind: 'renamed',
        target: { kind: 'column', relation: table.identity, column: table.primaryKey[0] },
        before: previous.tables[i].primaryKey[0],
        after: table.primaryKey[0],
      })),
    )

    expect(
      compareDesiredSchemas(previous, current).differences.some(
        (d) => d.kind === 'renamed',
      ),
    ).toBe(false)
  },
)

const Users = defineTable(
  'users',
  { id: string(), full: string(), code: string() },
  { primaryKey: 'id' },
)

const current = createDesiredSchemaSnapshot({ ...postgres, schemas: [Users] })
const relation = current.tables[0].identity
const rename = { relation, from: 'short', to: 'full' }

it('should retain other changes against the renamed destination', () => {
  const Before = defineTable(
    'users',
    { id: string(), short: nullable(string()), code: string() },
    { primaryKey: 'id' },
  )

  const previous = createDesiredSchemaSnapshot({ ...postgres, schemas: [Before] })
  const result = compareDesiredSchemas(previous, current, { renames: [rename] })
  expect(result.differences).toMatchObject([
    { kind: 'renamed', target: { column: { spelling: 'full' } } },
    {
      property: 'columnMapping',
      before: { property: 'short', identifier: { spelling: 'short' } },
      after: { property: 'full', identifier: { spelling: 'full' } },
    },
    {
      property: 'notNull',
      before: false,
      after: true,
      target: { column: { spelling: 'full' } },
    },
  ])
})

it('should preserve unexpected errors during rename validation', () => {
  const defect = new Error('unexpected defect')
  const intent = {
    ...rename,
    get from(): string {
      throw defect
    },
  }

  const result = attemptSync(() =>
    compareDesiredSchemas(current, current, { renames: [intent] }),
  )

  if (result.ok) throw new Error('Expected a validation defect')

  expect(result.error).toBe(defect)
})

it('should skip fresh tables and satisfied destinations without inventing lineage', () => {
  const empty = createDesiredSchemaSnapshot({ ...postgres, schemas: [] })
  for (const previous of [empty, current])
    expect(compareDesiredSchemas(previous, current, { renames: [rename] })).toEqual(
      compareDesiredSchemas(previous, current),
    )
})

it('should reject both and neither names on existing declarations', () => {
  const Both = defineTable(
    'users',
    { id: string(), short: string(), full: string() },
    { primaryKey: 'id' },
  )

  const Neither = defineTable('users', { id: string() }, { primaryKey: 'id' })
  for (const table of [Both, Neither]) {
    const previous = createDesiredSchemaSnapshot({ ...postgres, schemas: [table] })
    expect(compareDesiredSchemas(previous, current, { renames: [rename] })).toMatchObject(
      {
        status: 'unavailable',
        differences: [],
        issues: [{ code: 'invalidRename' }],
      },
    )
  }
})

it.each([
  [
    'unregistered',
    [
      {
        ...rename,
        relation: {
          ...relation,
          relation: { spelling: 'other', comparisonKey: 'other' },
        },
      },
    ],
  ],
  [
    'inconsistent identity',
    [
      {
        ...rename,
        relation: {
          ...relation,
          relation: { spelling: 'other', comparisonKey: 'users' },
        },
      },
    ],
  ],
  ['incomplete namespace', [{ ...rename, relation: { ...relation, namespace: [] } }]],
  ['invalid length', [{ ...rename, from: 'sensitive'.repeat(9) }]],
  ['malformed mapping', [null]],
  ['malformed list', null],
  ['desired source', [{ ...rename, from: 'id' }]],
  ['missing destination', [{ ...rename, to: 'unknown' }]],
  ['fan out', [rename, { ...rename, to: 'code' }]],
  ['fan in', [rename, { ...rename, from: 'third' }]],
  ['chain', [rename, { ...rename, from: 'full', to: 'code' }]],
] as const)('should reject %s even on identical snapshots', (_reason, renames) => {
  const result = compareDesiredSchemas(current, current, {
    renames: renames as readonly DesiredSchemaRename[],
  })

  expect(result).toMatchObject({
    status: 'unavailable',
    differences: [],
    issues: [{ code: 'invalidRename' }],
  })

  expect(JSON.stringify(result)).not.toContain('sensitive')
})

it('should reject folded equal SQLite names and use the snapshot spellings for genuine renames', () => {
  const before = defineTable(
    'USERS',
    { id: string(), SHORT: string(), code: string() },
    { primaryKey: 'id' },
  )

  const left = createDesiredSchemaSnapshot({ ...sqlite, schemas: [before] })
  const right = createDesiredSchemaSnapshot({ ...sqlite, schemas: [Users] })
  const intent = { ...rename, relation: left.tables[0].identity, to: 'FULL' }
  expect(
    compareDesiredSchemas(left, right, { renames: [intent] }).differences,
  ).toMatchObject([
    { kind: 'renamed', before: { spelling: 'SHORT' }, after: { spelling: 'full' } },
    {
      property: 'columnMapping',
      before: { property: 'SHORT' },
      after: { property: 'full' },
    },
  ])

  expect(
    compareDesiredSchemas(right, right, { renames: [{ ...intent, from: 'full' }] })
      .status,
  ).toBe('unavailable')
})
