import { date, nullable, number, pipe, string } from 'valibot'
import { expect, it } from 'vitest'

import {
  column,
  compareDesiredSchemas,
  createDesiredSchemaSnapshot,
  defineTable,
  desiredSchemaChecksum,
  parseDesiredSchemaSnapshot,
  reference,
  serializeDesiredSchemaSnapshot,
} from '@/index'

import {
  columnTarget,
  indexTarget,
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

const sqlite = {
  dialect: 'sqlite',
  namespaceContext: { writableDefault: [{ role: 'database', spelling: 'main' }] },
} as const

const contexts = [postgres, sqlite] as const
const Users = defineTable('users', { id: string() }, { primaryKey: 'id' })

it('should compare checked-in declarations across scope changes in canonical target order', () => {
  const table = (schema: string, name: string) =>
    defineTable(
      name,
      { id: string() },
      {
        primaryKey: 'id',
        namespace: [{ role: 'schema', spelling: schema }],
      },
    )

  const a = table('app', 'a."b')
  const b = table('app.a', '"b')
  const empty = createDesiredSchemaSnapshot({ ...postgres, schemas: [] })
  const snapshot = createDesiredSchemaSnapshot({ ...postgres, schemas: [b, a] })
  const restored = parseDesiredSchemaSnapshot(serializeDesiredSchemaSnapshot(snapshot))
  const result = compareDesiredSchemas(empty, restored)
  const reordered = createDesiredSchemaSnapshot({ ...postgres, schemas: [a, b] })

  expect(compareDesiredSchemas(empty, reordered)).toEqual(result)
  expect(result.status).toBe('complete')
  expect(result.compatibility?.baselineScopeCompatible).toBe(false)
  const targets = [relationTarget('app', 'a."b'), relationTarget('app.a', '"b')]
  expect(result.differences).toEqual(
    targets.map((target, i) => ({
      target,
      property: 'relation',
      kind: 'added',
      before: null,
      after: snapshot.tables[i],
    })),
  )

  expect(compareDesiredSchemas(restored, empty).differences).toEqual(
    targets.map((target, i) => ({
      target,
      property: 'relation',
      kind: 'removed',
      before: snapshot.tables[i],
      after: null,
    })),
  )
})

it('should distinguish namespace authority and explicit absence from table changes', () => {
  const empty = createDesiredSchemaSnapshot({ ...postgres, schemas: [] })
  const scoped = createDesiredSchemaSnapshot({
    ...postgres,
    schemas: [],
    migrationOwnership: [
      { kind: 'absentRelation', relation: { relation: 'users' } },
      { kind: 'completeNamespace', namespace: [{ role: 'schema', spelling: 'archive' }] },
    ],
  })

  expect(compareDesiredSchemas(empty, scoped).differences).toMatchObject([
    {
      target: relationTarget('app', 'users'),
      property: 'ownership',
      before: null,
      after: 'absent',
    },
    {
      target: namespaceTarget('archive'),
      property: 'ownership',
      before: null,
      after: 'completeNamespace',
    },
  ])
})

it.each(contexts)(
  'should separate $dialect ownership changes from declared column replacements',
  (context) => {
    const Before = defineTable(
      'users',
      { id: string(), email: string() },
      { primaryKey: 'id' },
    )

    const After = defineTable(
      'users',
      { id: string(), contact: string() },
      { primaryKey: 'id' },
    )

    const previous = createDesiredSchemaSnapshot({ ...context, schemas: [Before] })
    const current = createDesiredSchemaSnapshot({
      ...context,
      schemas: [After],
      migrationOwnership: [{ kind: 'relation', relation: After, shape: 'additive' }],
    })

    const result = compareDesiredSchemas(previous, current)
    expect(result.status).toBe('complete')

    expect(result.differences).toMatchObject([
      {
        property: 'ownership',
        before: 'complete',
        after: 'additive',
      },
      {
        property: 'column',
        kind: 'added',
        before: null,
        after: current.tables[0].columns[0],
      },
      {
        property: 'column',
        kind: 'removed',
        before: previous.tables[0].columns[0],
        after: null,
      },
    ])
  },
)

it.each(contexts)(
  'should report $dialect default, generation, nullability and unique changes independently',
  (context) => {
    const physicalType = { sqlite: 'INTEGER', postgresql: 'integer' }
    const databaseDefault = {
      kind: 'portableExpression',
      expression: 'currentTimestamp',
    } as const

    const before = defineTable(
      'records',
      {
        id: pipe(number(), column({ physicalType })),
        created: date(),
        code: nullable(string()),
      },
      { primaryKey: 'id' },
    )

    const after = defineTable(
      'records',
      {
        id: pipe(
          number(),
          column({ physicalType, generation: { kind: 'identity', mode: 'byDefault' } }),
        ),
        created: pipe(date(), column({ databaseDefault })),
        code: pipe(string(), column({ unique: true })),
      },
      { primaryKey: 'id' },
    )

    const result = compareDesiredSchemas(
      createDesiredSchemaSnapshot({ ...context, schemas: [before] }),
      createDesiredSchemaSnapshot({ ...context, schemas: [after] }),
    )

    expect(result.status).toBe('complete')

    expect(result.differences).toMatchObject([
      { property: 'notNull', before: false, after: true },
      { property: 'unique', before: false, after: true },
      { property: 'databaseDefault', before: { kind: 'none' }, after: databaseDefault },
      {
        property: 'generation',
        before: null,
        after: context.dialect === 'sqlite' ? 'autoIncrement' : 'byDefault',
      },
    ])
  },
)

it.each(contexts)(
  'should preserve $dialect primary key order and foreign key actions',
  (context) => {
    const capture = (reverse: boolean) => {
      const Members = defineTable(
        'members',
        {
          team: string(),
          user: reference(
            Users,
            'id',
            reverse ? { onDelete: 'cascade', onUpdate: 'restrict' } : {},
          ),
        },
        { primaryKey: reverse ? ['user', 'team'] : ['team', 'user'] },
      )

      return createDesiredSchemaSnapshot({ ...context, schemas: [Members, Users] })
    }

    const previous = capture(false)
    const current = capture(true)
    expect(compareDesiredSchemas(previous, current).differences).toMatchObject([
      {
        property: 'primaryKey',
        kind: 'changed',
        before: previous.tables[0].primaryKey,
        after: current.tables[0].primaryKey,
      },
      {
        property: 'reference',
        kind: 'changed',
        before: { onDelete: 'no action', onUpdate: 'no action' },
        after: { onDelete: 'cascade', onUpdate: 'restrict' },
      },
    ])
  },
)

it.each(contexts)(
  'should compare $dialect index origin and ordered definitions even when the name matches',
  (context) => {
    const capture = (name?: string, reverse = false) => {
      const Indexed = defineTable(
        'users',
        { id: string(), email: string() },
        {
          primaryKey: 'id',
          indexes: [
            {
              name,
              columns: reverse ? ['email', 'id'] : ['id', 'email'],
              unique: reverse,
            },
          ],
        },
      )

      return createDesiredSchemaSnapshot({ ...context, schemas: [Indexed] })
    }

    const generated = capture()
    const name = generated.tables[0].indexes[0].name.spelling
    const named = capture(name)
    const changed = capture(name, true)
    for (const [previous, current] of [
      [generated, named],
      [named, changed],
    ]) {
      expect(compareDesiredSchemas(previous, current).differences).toMatchObject([
        {
          property: 'index',
          kind: 'changed',
          before: previous.tables[0].indexes[0],
          after: current.tables[0].indexes[0],
        },
      ])
    }
  },
)

it('should retain distinct authored index names even for the same definition', () => {
  const capture = (name: string) => {
    const Accounts = defineTable(
      'accounts',
      { id: string(), email: string() },
      {
        primaryKey: 'id',
        indexes: [{ name, columns: ['email'] }],
      },
    )

    return createDesiredSchemaSnapshot({ ...postgres, schemas: [Accounts] })
  }

  expect(compareDesiredSchemas(capture('a'), capture('b')).differences).toMatchObject([
    {
      target: indexTarget('app', 'accounts', 'a'),
      kind: 'removed',
      property: 'index',
      after: null,
    },
    {
      target: indexTarget('app', 'accounts', 'b'),
      kind: 'added',
      property: 'index',
      before: null,
    },
  ])
})

it('should normalize PostgreSQL aliases and distinguish a SQLite INTEGER primary key', () => {
  const capture = (context: (typeof contexts)[number], type: string) => {
    const physicalType = { postgresql: type, sqlite: type }
    const Rows = defineTable(
      'rows',
      { id: pipe(number(), column({ physicalType })) },
      { primaryKey: 'id' },
    )

    return createDesiredSchemaSnapshot({ ...context, schemas: [Rows] })
  }

  expect(
    compareDesiredSchemas(capture(postgres, 'int4'), capture(postgres, 'integer')),
  ).toMatchObject({
    status: 'complete',
    differences: [],
    issues: [],
  })

  expect(
    compareDesiredSchemas(capture(sqlite, 'INT'), capture(sqlite, 'integer')).differences,
  ).toMatchObject([
    { property: 'dataType', kind: 'changed', before: 'INT', after: 'INTEGER' },
  ])
})

it('should preserve incomplete default evidence on equal checksums and alongside known changes', () => {
  const capture = (value: string, unique = false) => {
    const Tokens = defineTable(
      'tokens',
      {
        id: string(),
        token: pipe(
          string(),
          column({ unique, databaseDefault: { kind: 'literal', value } }),
        ),
      },
      { primaryKey: 'id' },
    )

    return createDesiredSchemaSnapshot({ ...postgres, schemas: [Tokens] })
  }

  const original = capture('sensitive')
  const rotated = capture('rotated')
  expect(desiredSchemaChecksum(original)).toBe(desiredSchemaChecksum(rotated))
  const result = compareDesiredSchemas(original, rotated)
  expect(result).toMatchObject({
    status: 'incomplete',
    differences: [],
    issues: [{ code: 'redactedDefault', target: columnTarget('app', 'tokens', 'token') }],
  })

  expect(JSON.stringify(result)).not.toMatch(/sensitive|rotated/)

  expect(compareDesiredSchemas(original, capture('rotated', true))).toMatchObject({
    status: 'incomplete',
    differences: [{ property: 'unique', before: false, after: true }],
  })
})

it('should refuse to compare declarations from incompatible environments', () => {
  const previous = createDesiredSchemaSnapshot({ ...postgres, schemas: [Users] })
  const current = createDesiredSchemaSnapshot({ ...sqlite, schemas: [Users] })
  const result = compareDesiredSchemas(previous, current)
  expect(result.status).toBe('unavailable')
  expect(result.compatibility?.reasons).toContain('dialect')
  expect(result.differences).toEqual([])
  expect(result.issues).toEqual([{ code: 'incompatibleEnvironment' }])
})
