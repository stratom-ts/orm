import { pipe, string } from 'valibot'
import { expect, it } from 'vitest'

import type { DesiredSchemaSnapshot } from '@/index'
import {
  checkDesiredSchemaCompatibility,
  column,
  compareDesiredSchemas,
  createDesiredSchemaSnapshot,
  defineTable,
} from '@/index'

import {
  columnTarget,
  identifier,
  namespaceTarget,
  relationTarget,
} from '../helpers/planTargets'

const postgres = {
  dialect: 'postgresql',
  namespaceContext: {
    writableDefault: [
      { role: 'database', spelling: 'test' },
      { role: 'schema', spelling: 'app' },
    ],
  },
} as const

const Users = defineTable(
  'users',
  { id: string(), email: string() },
  { primaryKey: 'id' },
)

const previous = createDesiredSchemaSnapshot({ ...postgres, schemas: [Users] })

it('should report physical remapping separately from explicit rename intent and residual changes', () => {
  const Changed = defineTable(
    'users',
    { id: string(), email: pipe(string(), column({ name: 'contact', unique: true })) },
    { primaryKey: 'id' },
  )

  const current = createDesiredSchemaSnapshot({ ...postgres, schemas: [Changed] })
  const result = compareDesiredSchemas(previous, current)
  expect(result.compatibility).toEqual(checkDesiredSchemaCompatibility(previous, current))
  expect(result.compatibility?.reasons).toEqual(['columnMapping'])
  expect(result.differences.map((d) => d.kind)).toEqual(['added', 'changed', 'removed'])

  const target = columnTarget('app', 'users', 'contact')
  const renamed = compareDesiredSchemas(previous, current, {
    renames: [{ relation: target.relation, from: 'email', to: 'contact' }],
  })

  expect(renamed.status).toBe('complete')

  expect(renamed.differences).toEqual([
    {
      target,
      property: 'column',
      kind: 'renamed',
      before: identifier('email'),
      after: identifier('contact'),
    },
    {
      target,
      property: 'columnMapping',
      kind: 'changed',
      before: { property: 'email', identifier: identifier('email') },
      after: { property: 'email', identifier: identifier('contact') },
    },
    { target, property: 'unique', kind: 'changed', before: false, after: true },
  ])
})

it('should distinguish an application property change with identical storage', () => {
  const Contacts = defineTable(
    'users',
    { id: string(), contact: pipe(string(), column({ name: 'email' })) },
    { primaryKey: 'id' },
  )

  const current = createDesiredSchemaSnapshot({ ...postgres, schemas: [Contacts] })
  expect(compareDesiredSchemas(previous, current).differences).toMatchObject([
    {
      property: 'columnMapping',
      target: columnTarget('app', 'users', 'email'),
      before: { property: 'email' },
      after: { property: 'contact' },
    },
  ])
})

it('should report explicit absences and complete namespaces without claiming a table drop', () => {
  const current = createDesiredSchemaSnapshot({
    ...postgres,
    schemas: [Users],
    migrationOwnership: [
      { kind: 'absentRelation', relation: { relation: 'old.users' } },
      { kind: 'completeNamespace' },
    ],
  })

  expect(compareDesiredSchemas(previous, current).differences).toEqual([
    {
      kind: 'changed',
      property: 'ownership',
      target: namespaceTarget('app'),
      before: null,
      after: 'completeNamespace',
    },
    {
      kind: 'changed',
      property: 'ownership',
      target: relationTarget('app', 'old.users'),
      before: null,
      after: 'absent',
    },
  ])
})

it('should retain known default presence changes and warn for added and removed redacted tables', () => {
  const Secret = defineTable(
    'users',
    {
      id: string(),
      email: pipe(
        string(),
        column({ databaseDefault: { kind: 'literal', value: 'private' } }),
      ),
    },
    { primaryKey: 'id' },
  )

  const current = createDesiredSchemaSnapshot({ ...postgres, schemas: [Secret] })
  const empty = createDesiredSchemaSnapshot({ ...postgres, schemas: [] })
  const target = columnTarget('app', 'users', 'email')
  const result = compareDesiredSchemas(previous, current)
  expect(result).toMatchObject({
    status: 'incomplete',
    differences: [
      {
        target,
        property: 'databaseDefault',
        before: { kind: 'none' },
        after: { kind: 'redacted' },
      },
    ],
  })

  expect(JSON.stringify(result)).not.toContain('private')

  for (const comparison of [
    compareDesiredSchemas(current, empty),
    compareDesiredSchemas(empty, current),
  ]) {
    expect(comparison.status).toBe('incomplete')
    expect(comparison.issues).toEqual([{ code: 'redactedDefault', target }])
  }
})

it.each([
  [undefined, 'invalidSnapshot'],
  [{ ...previous, formatVersion: 2 }, 'unsupportedFormat'],
  [{ ...previous, secret: 'sensitive' }, 'invalidSnapshot'],
  [{ ...previous, tables: [...previous.tables, ...previous.tables] }, 'invalidSnapshot'],
] as const)('should refuse invalid snapshot %s', (value, code) => {
  const input = value as unknown as DesiredSchemaSnapshot
  const result = compareDesiredSchemas(input, previous)
  expect(result).toEqual({
    status: 'unavailable',
    compatibility: null,
    differences: [],
    issues: [{ code, input: 'previous' }],
  })

  expect(compareDesiredSchemas(previous, input).issues).toEqual([
    { code, input: 'current' },
  ])
})

it('should preserve unexpected defects from inputs', () => {
  const defect = new Error('failed to access snapshot')
  const broken = {
    ...previous,
    get tables(): never {
      throw defect
    },
  }

  expect(() => compareDesiredSchemas(previous, broken)).toThrow(defect)
})
