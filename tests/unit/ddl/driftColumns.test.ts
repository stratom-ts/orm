import { date, nullable, number, pipe, string } from 'valibot'
import { expect, it } from 'vitest'

import { compareSchemaDrift } from '@/ddl/schemaDrift'
import type {
  CatalogColumn,
  CatalogCoverage,
  CatalogRelation,
  CatalogTable,
} from '@/dialects'
import type { DesiredSchemaSnapshot } from '@/index'
import { column, createDesiredSchemaSnapshot, defineTable } from '@/index'

import { columnTarget, relationTarget } from '../helpers/planTargets'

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

const absent = { state: 'absent' } as const
const unknown = { state: 'unknown', reason: 'sensitive diagnostic' } as const
const complete = { state: 'complete' } as const
const empty = { items: [], coverage: complete } as const
const supported = { state: 'supported', fidelity: 'native' } as const

function present<T>(value: T) {
  return { state: 'present' as const, value }
}

function observed(
  name: string,
  dataType: string,
  overrides: Partial<CatalogColumn> = {},
): CatalogColumn {
  return {
    name,
    position: name === 'id' ? 1 : 2,
    dataType: present({
      native: dataType,
      comparisonKey: dataType,
      family: dataType,
      parameters: [],
      userDefined: absent,
    }),
    nullable: present(false),
    default: absent,
    generation: absent,
    nativeDefinition: absent,
    ...overrides,
  }
}

function observedTable(columns: CatalogTable['columns']): CatalogTable {
  return {
    columns,
    primaryKey: present({
      name: absent,
      columns: ['id'],
      semantics: present({ kind: 'simple' as const }),
      validity: present('valid' as const),
      nativeDefinition: absent,
    }),
    uniqueConstraints: empty,
    foreignKeys: empty,
    indexes: empty,
    options: empty,
    opaqueObjects: empty,
  }
}

function compare(
  baseline: DesiredSchemaSnapshot,
  items: readonly CatalogColumn[],
  coverage: CatalogCoverage = complete,
) {
  const { identity, shape } = baseline.tables[0]
  const relation: CatalogRelation = {
    identity,
    management: 'managed',
    kind: 'table',
    persistence: 'permanent',
    owner: absent,
    nativeDefinition: absent,
    table: present(observedTable({ items, coverage })),
  }

  const namespace = {
    identity: identity.namespace,
    owner: absent,
    relations: { items: [relation], coverage: complete },
  }

  return compareSchemaDrift(baseline, {
    source: { dialect: baseline.dialect, version: 'test' },
    namespaceContext: baseline.profile.namespaceContext,
    request: {
      relations: [{ identity, shape }],
      absentRelations: [],
      completeNamespaces: [],
    },
    capabilities: {
      namespaces: supported,
      identity: supported,
      richObjects: supported,
      relationOwner: supported,
    },
    namespaces: { items: [namespace], coverage: complete },
    nameReservations: empty,
    constraintNameReservations: empty,
    diagnostics: [],
  })
}

const Users = defineTable(
  'users',
  { id: string(), email: string() },
  { primaryKey: 'id' },
)

const users = createDesiredSchemaSnapshot({ ...postgres, schemas: [Users] })
const id = observed('id', 'text')
const email = columnTarget('app', 'users', 'email')

it.each([
  [false, false, false],
  [false, true, true],
  [true, false, true],
  [true, true, false],
])(
  'should compare declared nullable=%s with live nullable=%s',
  (declared, live, changed) => {
    const table = defineTable(
      'users',
      { id: string(), email: declared ? nullable(string()) : string() },
      { primaryKey: 'id' },
    )

    const snapshot = createDesiredSchemaSnapshot({ ...postgres, schemas: [table] })
    const result = compare(snapshot, [
      id,
      observed('email', 'text', { nullable: present(live) }),
    ])

    expect(result.differences).toEqual(
      changed ? [{ target: email, property: 'notNull', kind: 'changed' }] : [],
    )
  },
)

it('should check a missing baseline column under both shapes and ignore only permitted extras', () => {
  const additive = createDesiredSchemaSnapshot({
    ...postgres,
    schemas: [Users],
    migrationOwnership: [{ kind: 'relation', relation: Users, shape: 'additive' }],
  })

  const columns = [id, observed('other', 'text', { default: unknown })]
  const missing = { target: email, property: 'column', kind: 'missing' }
  const extra = {
    target: columnTarget('app', 'users', 'other'),
    property: 'column',
    kind: 'extra',
  }

  expect(compare(users, columns)).toEqual({
    status: 'complete',
    differences: [missing, extra],
    issues: [],
  })

  expect(compare(additive, columns)).toEqual({
    status: 'complete',
    differences: [missing],
    issues: [],
  })
})

it('should avoid claiming absence from partial coverage while retaining known changes', () => {
  const report = compare(users, [observed('id', 'uuid')], {
    state: 'partial',
    remainder: unknown,
  })

  expect(report).toEqual({
    status: 'incomplete',
    differences: [
      {
        target: columnTarget('app', 'users', 'id'),
        property: 'dataType',
        kind: 'changed',
      },
    ],
    issues: [
      {
        target: relationTarget('app', 'users'),
        property: 'column',
        code: 'incompleteEvidence',
      },
    ],
  })
})

it('should keep property evidence independent without exposing native definitions', () => {
  const result = compare(users, [
    id,
    observed('email', 'text', {
      dataType: unknown,
      nullable: present(true),
      generation: present({
        kind: 'computed',
        storage: 'stored',
        expression: 'sensitive expression',
      }),
      default: present({
        kind: 'nativeExpression',
        native: 'sensitive sql',
        comparisonKey: unknown,
      }),
    }),
  ])

  expect(result).toEqual({
    status: 'incomplete',
    differences: [
      { target: email, property: 'databaseDefault', kind: 'changed' },
      { target: email, property: 'notNull', kind: 'changed' },
    ],
    issues: [
      { target: email, property: 'dataType', code: 'incompleteEvidence' },
      { target: email, property: 'databaseDefault', code: 'incompleteEvidence' },
      { target: email, property: 'generation', code: 'unsupportedSemantics' },
    ],
  })
})

it('should use normalized type keys and compare PostgreSQL identity modes', () => {
  const Rows = defineTable(
    'rows',
    {
      id: pipe(
        number(),
        column({
          physicalType: { postgresql: 'integer' },
          generation: { kind: 'identity', mode: 'byDefault' },
        }),
      ),
    },
    { primaryKey: 'id' },
  )

  const baseline = createDesiredSchemaSnapshot({ ...postgres, schemas: [Rows] })
  const generated = (mode: 'always' | 'byDefault') =>
    observed('id', 'int4', { generation: present({ kind: 'identity', mode }) })

  expect(compare(baseline, [generated('byDefault')]).differences).toEqual([])

  expect(compare(baseline, [generated('always')]).differences).toEqual([
    {
      target: columnTarget('app', 'rows', 'id'),
      property: 'generation',
      kind: 'changed',
    },
  ])
})

it('should recognize SQLite rowid aliases independently of affinity and autoincrement', () => {
  const capture = (type: string) => {
    const Rows = defineTable(
      'rows',
      {
        id: pipe(number(), column({ physicalType: { sqlite: type } })),
      },
      { primaryKey: 'id' },
    )

    return createDesiredSchemaSnapshot({ ...sqlite, schemas: [Rows] })
  }

  const implicit = capture('INTEGER')
  const ordinary = capture('INT')
  const alias = (autoIncrement: boolean) =>
    observed('ID', 'integer', {
      generation: present({ kind: 'rowidAlias', autoIncrement }),
    })

  expect(compare(implicit, [alias(false)])).toEqual({
    status: 'complete',
    differences: [],
    issues: [],
  })

  for (const result of [
    compare(ordinary, [alias(false)]),
    compare(implicit, [alias(true)]),
    compare(implicit, [observed('id', 'INT')]),
  ])
    expect(result.differences).toMatchObject([
      { property: 'generation', kind: 'changed' },
    ])

  const duplicates = [alias(false), observed('id', 'INT')]
  const result = compare(implicit, duplicates)
  expect(result).toMatchObject({
    status: 'incomplete',
    differences: [],
    issues: [{ code: 'ambiguousMatch', property: 'column' }],
  })

  expect(compare(implicit, duplicates.reverse())).toEqual(result)
})

function withDefault(native: string, normalized = native): CatalogColumn['default'] {
  return present({ kind: 'nativeExpression', native, comparisonKey: present(normalized) })
}

it('should distinguish SQLite NULL from an absent default', () => {
  const Rows = defineTable(
    'rows',
    {
      id: string(),
      email: pipe(
        nullable(string()),
        column({
          databaseDefault: { kind: 'literal', value: null },
        }),
      ),
    },
    { primaryKey: 'id' },
  )

  const baseline = createDesiredSchemaSnapshot({ ...sqlite, schemas: [Rows] })
  const field = (value: CatalogColumn['default']) =>
    observed('email', 'TEXT', { nullable: present(true), default: value })

  expect(compare(baseline, [id, field(withDefault('NULL', 'null'))]).differences).toEqual(
    [],
  )

  expect(compare(baseline, [id, field(absent)]).differences).toMatchObject([
    { property: 'databaseDefault', kind: 'changed' },
  ])
})

it('should compare portable default keywords without trusting erased casts', () => {
  const Events = defineTable(
    'events',
    {
      id: string(),
      created: pipe(
        date(),
        column({
          databaseDefault: { kind: 'portableExpression', expression: 'currentTimestamp' },
        }),
      ),
    },
    { primaryKey: 'id' },
  )

  const baseline = createDesiredSchemaSnapshot({ ...postgres, schemas: [Events] })
  const observe = (native: string, key: string) =>
    compare(baseline, [
      id,
      observed('created', 'timestamptz', { default: withDefault(native, key) }),
    ])

  expect(observe('(CURRENT_TIMESTAMP)', 'current_timestamp')).toEqual({
    status: 'complete',
    differences: [],
    issues: [],
  })

  for (const differing of [
    observe('CURRENT_DATE', 'CURRENT_DATE'),
    observe("'sensitive'::text", "'sensitive'"),
  ])
    expect(differing).toMatchObject({
      status: 'complete',
      differences: [{ property: 'databaseDefault', kind: 'changed' }],
    })

  expect(observe('CURRENT_TIMESTAMP::"sensitive"', 'current_timestamp')).toMatchObject({
    status: 'incomplete',
    differences: [],
    issues: [{ property: 'databaseDefault', code: 'unsupportedSemantics' }],
  })
})

it('should compare redacted default presence without inferring literal equality', () => {
  const Tokens = defineTable(
    'users',
    {
      id: string(),
      email: pipe(
        string(),
        column({
          databaseDefault: { kind: 'literal', value: 'sensitive' },
        }),
      ),
    },
    { primaryKey: 'id' },
  )

  const baseline = createDesiredSchemaSnapshot({ ...postgres, schemas: [Tokens] })
  const literal = observed('email', 'text', {
    default: withDefault("'sensitive'::text", "'sensitive'"),
  })

  const changed = { target: email, property: 'databaseDefault', kind: 'changed' }
  const issue = { target: email, property: 'databaseDefault', code: 'redactedDefault' }
  expect(compare(baseline, [id, literal])).toEqual({
    status: 'incomplete',
    differences: [],
    issues: [issue],
  })

  expect(compare(baseline, [id, observed('email', 'text')])).toEqual({
    status: 'incomplete',
    differences: [changed],
    issues: [issue],
  })

  expect(compare(users, [id, literal])).toEqual({
    status: 'complete',
    differences: [changed],
    issues: [],
  })
})
