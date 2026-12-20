import { string } from 'valibot'
import { expect, it } from 'vitest'

import type { CompiledQuery, QuerySessionIdentity, SelectAst } from '@/dialects'
import { defineTable, postgresDialect, reference } from '@/index'
import { createValueMapper } from '@/query/mapping'

const A = defineTable('a', { id: string() }, { primaryKey: 'id' })
const B = defineTable('b', { id: string() }, { primaryKey: 'id' })

function selectId(relation: string, schema?: string): SelectAst {
  return {
    kind: 'select',
    relation: {
      relation,
      namespace:
        schema === undefined ? undefined : [{ role: 'schema', spelling: schema }],
    },
    selection: [{ kind: 'column', column: 'id' }],
  }
}

function session(schema: string, database = 'test'): QuerySessionIdentity {
  return {
    database,
    namespaceContext: { writableDefault: [{ role: 'schema', spelling: schema }] },
  }
}

function expectSchema(compiled: CompiledQuery, schema: string, other: string) {
  expect(() => compiled.assertSession?.(session(schema))).not.toThrow()
  expect(() => compiled.assertSession?.(session(other))).toThrow(/current schema/)
}

it.each([
  ['a', 'alpha', 'b', 'beta'],
  ['b', 'beta', 'a', 'alpha'],
])('should isolate %s in %s from %s in %s on one resolver', (a, first, b, second) => {
  const query = postgresDialect.query.resolve([A, B])
  const earlier = query.compile(selectId(a, first))
  expectSchema(earlier, first, second)

  const later = query.compile(selectId(b, second))
  const unqualified = query.compile(selectId(a))
  expectSchema(earlier, first, second)
  expectSchema(later, second, first)
  expect(unqualified.assertSession).toBeUndefined()
})

it('should discard lookups when column lowering fails', () => {
  const query = postgresDialect.query.resolve([A, B])
  expect(() =>
    query.compile({
      ...selectId('a', 'alpha'),
      selection: [{ kind: 'column', column: 'missing' }],
    }),
  ).toThrow(/Unknown application column/)

  expect(query.compile(selectId('a')).assertSession).toBeUndefined()
  expectSchema(query.compile(selectId('b', 'beta')), 'beta', 'alpha')
})

it('should discard lookups when SQL generation fails after lowering', () => {
  const query = postgresDialect.query.resolve([A, B])
  const earlier = query.compile(selectId('b', 'beta'))

  expect(() =>
    query.compile({
      ...selectId('b'),
      selection: [
        { kind: 'column', column: 'id', relation: selectId('a', 'alpha').relation },
      ],
    }),
  ).toThrow(/not in query/)

  expect(query.compile(selectId('b')).assertSession).toBeUndefined()
  expectSchema(earlier, 'beta', 'alpha')
})

it('should keep nested schema and explicit database checks on the containing query', () => {
  const query = postgresDialect.query.resolve([A, B])
  const nested = query.compile({
    ...selectId('a'),
    where: {
      kind: 'exists',
      query: {
        ...selectId('b'),
        relation: {
          relation: 'b',
          namespace: [
            { role: 'database', spelling: 'test' },
            { role: 'schema', spelling: 'beta' },
          ],
        },
      },
    },
  })

  expect(query.compile(selectId('b')).assertSession).toBeUndefined()
  expectSchema(nested, 'beta', 'alpha')
  expect(() => nested.assertSession?.(session('beta', 'other'))).toThrow(/database/)
})

it('should check only the database when an omitted namespace has a registration default', () => {
  const query = postgresDialect.query.resolve([A], {
    registrationDefault: [
      { role: 'database', spelling: 'test' },
      { role: 'schema', spelling: 'alpha' },
    ],
  })

  const compiled = query.compile(selectId('a'))
  expect(compiled.sql).toContain('from "alpha"."a"')
  expect(() => compiled.assertSession?.({ database: 'test' })).not.toThrow()
  expect(() => compiled.assertSession?.(session('beta'))).not.toThrow()
  expect(() => compiled.assertSession?.(session('alpha', 'other'))).toThrow(/database/)
})

it('should retain reference mapping requirements across compilations', () => {
  const QualifiedA = defineTable(
    'a',
    { id: string() },
    {
      primaryKey: 'id',
      namespace: [{ role: 'schema', spelling: 'alpha' }],
    },
  )

  const Child = defineTable(
    'child',
    { id: reference(QualifiedA, 'id') },
    { primaryKey: 'id' },
  )

  const registered = [A, Child]
  const query = postgresDialect.query.resolve(registered)
  const earlier = query.compile(selectId('a', 'beta'))
  createValueMapper(postgresDialect, undefined, registered, query)

  expectSchema(earlier, 'beta', 'alpha')
  const mapped = query.compile(selectId('child'))
  expectSchema(mapped, 'alpha', 'beta')
  const conflicting = query.compile(selectId('a', 'beta'))
  expect(() => conflicting.assertSession?.(session('beta'))).toThrow(/schema.*alpha/)
  expect(() => conflicting.assertSession?.(session('alpha'))).toThrow(/schema.*beta/)
  expectSchema(mapped, 'alpha', 'beta')
  expectSchema(query.compile(selectId('child')), 'alpha', 'beta')
})
