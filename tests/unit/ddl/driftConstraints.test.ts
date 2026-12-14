import { pipe, string } from 'valibot'
import { expect, it } from 'vitest'

import { compareSchemaDrift } from '@/ddl/schemaDrift'
import type { CatalogTable, MigrationRelationShape } from '@/index'
import { column, createDesiredSchemaSnapshot, defineTable, reference } from '@/index'
import { createCatalogRequest } from '@/migrations/migrationOwnership'

import { completePostgresCatalog } from '../dialects/postgresCatalogFixtures'
import { columnTarget, indexTarget, relationTarget } from '../helpers/planTargets'

const namespaceContext = {
  writableDefault: [
    { role: 'database', spelling: 'test' },
    { role: 'schema', spelling: 'app' },
  ],
} as const

const Parent = defineTable('parents', { id: string() }, { primaryKey: 'id' })
const Child = defineTable(
  'children',
  {
    code: pipe(string(), column({ unique: true })),
    parent: reference(Parent, 'id', { onDelete: 'cascade' }),
  },
  {
    primaryKey: ['parent', 'code'],
    indexes: [
      { columns: ['code'] },
      { name: 'exact.name', columns: ['code', 'parent'], unique: true },
    ],
  },
)

const schemas = [Child, Parent]
const parentTarget = columnTarget('app', 'children', 'parent')
const codeTarget = columnTarget('app', 'children', 'code')
const childTarget = relationTarget('app', 'children')
const namedTarget = indexTarget('app', 'children', 'exact.name')
const unknown = { state: 'unknown', reason: 'sensitive' } as const
const unsupported = { state: 'unsupported', by: 'adapter', reason: 'sensitive' } as const
const text = (name: string) => ({ name, dataType: 'text', isNullable: false })

function fixture(shape: MigrationRelationShape) {
  const migrationOwnership = [{ kind: 'relation' as const, relation: Child, shape }]
  const baseline = createDesiredSchemaSnapshot({
    schemas,
    namespaceContext,
    dialect: 'postgresql',
    migrationOwnership,
  })

  const catalog = completePostgresCatalog(
    {
      namespaceContext,
      nameReservations: [],
      constraintNameReservations: [],
      tables: [
        {
          schema: 'app',
          name: 'children',
          columns: [text('parent'), text('code')],
          primaryKey: { name: 'old_pk', columns: ['parent', 'code'] },
          uniqueConstraints: [{ name: 'old_uq', columns: ['code'] }],
          foreignKeys: [
            {
              name: 'old_fk',
              columns: ['parent'],
              referencedSchema: 'app',
              referencedTable: 'parents',
              referencedColumns: ['id'],
              onDelete: 'cascade',
              onUpdate: 'no action',
            },
          ],
          indexes: [
            { name: 'historical', columns: ['code'], unique: false },
            { name: 'exact.name', columns: ['code', 'parent'], unique: true },
          ],
        },
        {
          schema: 'app',
          name: 'parents',
          columns: [text('id')],
          primaryKey: { name: 'parent_pk', columns: ['id'] },
        },
      ],
    },
    createCatalogRequest(schemas, migrationOwnership),
  )

  return { baseline, catalog }
}

function report(
  changes: (table: CatalogTable) => Partial<CatalogTable>,
  shape: MigrationRelationShape = 'complete',
) {
  const { baseline, catalog } = fixture(shape)
  const [namespace] = catalog.namespaces.items
  const [child, parent] = namespace.relations.items
  const { table } = child

  if (table.state !== 'present') throw new Error('Missing fixture table')

  const modified = {
    ...child,
    table: { ...table, value: { ...table.value, ...changes(table.value) } },
  }

  const relations = { ...namespace.relations, items: [modified, parent] }
  return compareSchemaDrift(baseline, {
    ...catalog,
    namespaces: { ...catalog.namespaces, items: [{ ...namespace, relations }] },
  })
}

const complete = <T>(...items: T[]) => ({
  items,
  coverage: { state: 'complete' as const },
})

const name = (value: string) => ({ state: 'present' as const, value })
const generated = fixture('complete').baseline.tables[0].indexes.find(
  (index) => index.origin === 'generated',
)!

const generatedTarget = indexTarget('app', 'children', generated.name.spelling)

it('should match generated objects by semantics while retaining authored index names', () => {
  expect(report(() => ({}))).toEqual({ status: 'complete', differences: [], issues: [] })
  const result = report(
    ({
      indexes: {
        items: [old, named],
      },
    }) => ({
      indexes: complete(old, { ...named, name: name('different') }),
    }),
  )

  expect(result.differences).toEqual(
    expect.arrayContaining([
      { target: namedTarget, property: 'index', kind: 'missing' },
      {
        target: indexTarget('app', 'children', 'different'),
        property: 'index',
        kind: 'extra',
      },
    ]),
  )
})

it('should detect key and index order, uniqueness and different FK actions', () => {
  const result = report(
    ({
      primaryKey,
      foreignKeys,
      indexes: {
        items: [old, named],
      },
    }) => ({
      primaryKey:
        primaryKey.state === 'present'
          ? {
              ...primaryKey,
              value: { ...primaryKey.value, columns: ['code', 'parent'] },
            }
          : primaryKey,
      foreignKeys: complete({ ...foreignKeys.items[0], onUpdate: 'restrict' as const }),
      indexes: complete(
        { ...old, name: name(generated.name.spelling), unique: true },
        { ...named, columns: ['parent', 'code'] },
      ),
    }),
  )

  expect(result.status).toBe('complete')
  expect(result.differences).toHaveLength(4)

  expect(result.differences).toEqual(
    expect.arrayContaining([
      { target: childTarget, property: 'primaryKey', kind: 'changed' },
      { target: parentTarget, property: 'reference', kind: 'changed' },
      { target: namedTarget, property: 'index', kind: 'changed' },
      { target: generatedTarget, property: 'index', kind: 'changed' },
    ]),
  )
})

it('should ignore permitted additive extras but still require the exact reference', () => {
  const result = report(
    ({ uniqueConstraints, foreignKeys, indexes }) => ({
      uniqueConstraints: complete(...uniqueConstraints.items, {
        ...uniqueConstraints.items[0],
        name: name('other'),
        columns: ['parent'],
      }),
      foreignKeys: complete({ ...foreignKeys.items[0], referencedColumns: ['other'] }),
      indexes: complete(...indexes.items, {
        ...indexes.items[0],
        name: name('extra'),
        columns: ['parent'],
      }),
    }),
    'additive',
  )

  expect(result).toEqual({
    status: 'complete',
    issues: [],
    differences: [{ target: parentTarget, property: 'reference', kind: 'missing' }],
  })
})

it('should report absent keys when their absence is proven', () => {
  const result = report(() => ({
    primaryKey: { state: 'absent' },
    uniqueConstraints: complete(),
    foreignKeys: complete(),
  }))

  expect(result.differences).toEqual(
    expect.arrayContaining([
      { target: childTarget, property: 'primaryKey', kind: 'missing' },
      { target: codeTarget, property: 'unique', kind: 'missing' },
      { target: parentTarget, property: 'reference', kind: 'missing' },
    ]),
  )
})

it('should withhold missing differences for partial or unknown evidence', () => {
  const partial = {
    items: [],
    coverage: { state: 'partial', remainder: unknown },
  } as const

  const result = report(() => ({
    primaryKey: unknown,
    uniqueConstraints: partial,
    foreignKeys: partial,
    indexes: partial,
  }))

  expect(result.status).toBe('incomplete')
  expect(result.differences).toEqual([])

  expect(result.issues).toEqual(
    expect.arrayContaining(
      ['primaryKey', 'unique', 'reference', 'index'].map((property) => ({
        target: childTarget,
        property,
        code: 'incompleteEvidence',
      })),
    ),
  )

  expect(JSON.stringify(result)).not.toContain('sensitive')
})

it('should reject ambiguous semantic matches independently of ownership', () => {
  const result = report(
    ({ uniqueConstraints, foreignKeys, indexes }) => ({
      uniqueConstraints: complete(...uniqueConstraints.items, {
        ...uniqueConstraints.items[0],
        name: name('second_key'),
      }),
      foreignKeys: complete(...foreignKeys.items, {
        ...foreignKeys.items[0],
        name: name('second_ref'),
      }),
      indexes: complete(...indexes.items, {
        ...indexes.items[0],
        name: name('second_index'),
      }),
    }),
    'additive',
  )

  expect(result.status).toBe('incomplete')
  expect(result.differences).toEqual([])

  expect(result.issues).toEqual(
    expect.arrayContaining([
      { target: generatedTarget, property: 'index', code: 'ambiguousMatch' },
      { target: parentTarget, property: 'reference', code: 'ambiguousMatch' },
      { target: codeTarget, property: 'unique', code: 'ambiguousMatch' },
    ]),
  )
})

it('should preserve known invalidity separately from unsupported and unknown evidence', () => {
  const invalid = { state: 'present', value: 'invalid' } as const
  const result = report(
    ({
      uniqueConstraints,
      foreignKeys,
      indexes: {
        items: [old, named],
      },
    }) => ({
      uniqueConstraints: complete({
        ...uniqueConstraints.items[0],
        semantics: unsupported,
      }),
      foreignKeys: complete({ ...foreignKeys.items[0], validity: invalid }),
      indexes: complete({ ...old, validity: invalid }, { ...named, validity: unknown }),
    }),
  )

  expect(result.status).toBe('incomplete')

  expect(result.differences).toEqual(
    expect.arrayContaining([
      { target: parentTarget, property: 'reference', kind: 'invalid' },
      { target: generatedTarget, property: 'index', kind: 'invalid' },
    ]),
  )

  expect(result.issues).toEqual(
    expect.arrayContaining([
      { target: codeTarget, property: 'unique', code: 'unsupportedSemantics' },
      { target: namedTarget, property: 'index', code: 'incompleteEvidence' },
    ]),
  )

  expect(JSON.stringify(result)).not.toContain('sensitive')
})

it('should reject a single catalog index claimed by both name and definition', () => {
  const result = report(({ indexes }) => ({
    indexes: complete({ ...indexes.items[0], name: name('exact.name') }),
  }))

  expect(result.status).toBe('incomplete')
  expect(result.differences).toEqual([])

  expect(result.issues).toEqual(
    expect.arrayContaining([
      { target: generatedTarget, property: 'index', code: 'ambiguousMatch' },
      { target: namedTarget, property: 'index', code: 'ambiguousMatch' },
    ]),
  )
})

it('should report conflicting and unavailable index identities in either order', () => {
  const compare = (reverse: boolean) =>
    report(({ indexes }) => {
      const [old, named] = indexes.items
      const items = [old, old, { ...named, name: unknown }]
      return { indexes: complete(...(reverse ? items.reverse() : items)) }
    })

  const result = compare(false)
  expect(compare(true)).toEqual(result)
  expect(result.status).toBe('incomplete')
  expect(result.differences).toEqual([])

  expect(result.issues).toEqual(
    expect.arrayContaining([
      { target: childTarget, property: 'index', code: 'ambiguousMatch' },
      { target: childTarget, property: 'index', code: 'incompleteEvidence' },
    ]),
  )
})

it('should guard unmatched invalid indexes even under additive ownership', () => {
  const result = report(
    ({ indexes }) => ({
      indexes: complete(...indexes.items, {
        ...indexes.items[0],
        columns: ['parent'],
        name: name('residue'),
        validity: { state: 'present', value: 'invalid' },
      }),
    }),
    'additive',
  )

  expect(result).toEqual({
    status: 'incomplete',
    differences: [],
    issues: [
      {
        target: indexTarget('app', 'children', 'residue'),
        property: 'index',
        code: 'unsupportedSemantics',
      },
    ],
  })
})
