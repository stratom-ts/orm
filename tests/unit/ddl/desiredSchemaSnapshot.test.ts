import { date, nullable, number, optional, pipe, string } from 'valibot'
import { expect, it, vi } from 'vitest'

import type {
  ColumnNamingFunction,
  DesiredSchemaSnapshotOptions,
  MigrationOwnershipDeclaration,
  ReferenceTarget,
} from '@/index'
import {
  SchemaError,
  checkDesiredSchemaCompatibility,
  column,
  createDesiredSchemaSnapshot,
  defineTable,
  desiredSchemaChecksum,
  parseDesiredSchemaSnapshot,
  postgresDialect,
  reference,
  serializeDesiredSchemaSnapshot,
} from '@/index'
import { attemptSync } from '@/utils/error'

import { planPostgresMigration } from '../dialects/postgresCatalogFixtures'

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
const More = defineTable('users', { id: string(), email: string() }, { primaryKey: 'id' })

function registration(reverse: boolean) {
  const childTarget = vi.fn<() => ReferenceTarget>()
  const Parent = defineTable(
    'Ä."Parent',
    {
      id: pipe(string(), column({ name: 'Key."Part' })),
      child: nullable(reference(string(), childTarget, 'code')),
    },
    { primaryKey: 'id' },
  )

  const parent = reference(Parent, 'id', { onDelete: 'cascade' })
  const code = pipe(string(), column({ unique: true }))
  const named = { name: 'Exact."Index', columns: ['parent' as const, 'code' as const] }
  const generated = { columns: ['code' as const], unique: true }
  const Child = defineTable('Child', reverse ? { code, parent } : { parent, code }, {
    primaryKey: ['parent', 'code'],
    indexes: reverse ? [generated, named] : [named, generated],
  })

  childTarget.mockReturnValue(Child)

  const migrationOwnership: MigrationOwnershipDeclaration[] = [
    { kind: 'relation', relation: Child, shape: 'additive' },
    { kind: 'completeNamespace' },
    { kind: 'absentRelation', relation: { relation: 'z' } },
    { kind: 'absentRelation', relation: { relation: 'a' } },
  ]

  return {
    schemas: reverse ? [Parent, Child] : [Child, Parent],
    migrationOwnership: reverse ? migrationOwnership.reverse() : migrationOwnership,
  }
}

it.each(contexts)(
  'should persist one canonical $dialect graph across registration orders',
  (context) => {
    const columns = vi.fn<ColumnNamingFunction>(({ column }) => 'Db_' + column)
    const capture = (reverse: boolean) =>
      createDesiredSchemaSnapshot({
        ...context,
        ...registration(reverse),
        naming: { columns },
      })

    const snapshot = capture(false)
    const text = serializeDesiredSchemaSnapshot(snapshot)
    const restored = parseDesiredSchemaSnapshot(text)

    expect(restored).toEqual(snapshot)
    expect(Object.isFrozen(restored.tables[0].columns[0])).toBe(true)
    expect(serializeDesiredSchemaSnapshot(restored)).toBe(text)
    expect(desiredSchemaChecksum(restored)).toBe(desiredSchemaChecksum(snapshot))
    expect(columns).toHaveBeenCalledTimes(3)
    expect(serializeDesiredSchemaSnapshot(capture(true))).toBe(text)

    expect(restored.ownership.absentRelations.map((id) => id.relation.spelling)).toEqual([
      'a',
      'z',
    ])

    expect(restored.ownership.completeNamespaces).toEqual([
      restored.tables[0].identity.namespace,
    ])
  },
)

it.each(contexts)(
  'should retain $dialect physical names, key order, cyclic references and index origins',
  (context) => {
    const {
      tables: [child, parent],
    } = createDesiredSchemaSnapshot({
      ...context,
      ...registration(false),
      naming: { columns: ({ column }) => 'Db_' + column },
    })

    expect(parent.identity.relation).toEqual({
      spelling: 'Ä."Parent',
      comparisonKey: context.dialect === 'sqlite' ? 'Ä."parent' : 'Ä."Parent',
    })

    expect(parent.columns.find((c) => c.property === 'child')).toMatchObject({
      notNull: false,
      reference: { relation: child.identity, column: { spelling: 'Db_code' } },
    })

    expect(child.shape).toBe('additive')
    expect(child.columns.find((c) => c.property === 'code')?.unique).toBe(true)

    expect(child.columns.find((c) => c.property === 'parent')?.reference).toEqual({
      relation: parent.identity,
      column: parent.primaryKey[0],
      onDelete: 'cascade',
      onUpdate: 'no action',
    })

    expect(parent.primaryKey[0].spelling).toBe('Key."Part')
    expect(child.primaryKey.map((id) => id.spelling)).toEqual(['Db_parent', 'Db_code'])

    expect(child.indexes.find((i) => i.origin === 'explicit')).toMatchObject({
      name: { spelling: 'Exact."Index' },
      columns: child.primaryKey,
      unique: false,
    })

    expect(child.indexes.find((i) => i.origin === 'generated')).toMatchObject({
      columns: [child.primaryKey[1]],
      unique: true,
    })
  },
)

it('should distinguish storage changes hidden behind the same create_table step', () => {
  const Typed = defineTable(
    'users',
    { id: pipe(string(), column({ physicalType: { postgresql: 'varchar(42)' } })) },
    { primaryKey: 'id' },
  )

  const catalog = {
    namespaceContext: postgres.namespaceContext,
    tables: [],
    nameReservations: [],
    constraintNameReservations: [],
  }

  const plan = planPostgresMigration([Users], catalog, postgresDialect)
  expect(plan.steps.some((step) => step.kind === 'create_table')).toBe(true)
  expect(planPostgresMigration([Typed], catalog, postgresDialect)).toEqual(plan)
  const before = createDesiredSchemaSnapshot({ ...postgres, schemas: [Users] })
  const after = createDesiredSchemaSnapshot({ ...postgres, schemas: [Typed] })
  expect(desiredSchemaChecksum(after)).not.toBe(desiredSchemaChecksum(before))
})

it.each(contexts)(
  'should preserve $dialect generation and portable defaults',
  (context) => {
    const Records = defineTable(
      'records',
      {
        id: pipe(
          number(),
          column({
            physicalType: { sqlite: 'INTEGER', postgresql: 'integer' },
            generation: { kind: 'identity', mode: 'byDefault' },
          }),
        ),
        created: pipe(
          date(),
          column({
            databaseDefault: {
              kind: 'portableExpression',
              expression: 'currentTimestamp',
            },
          }),
        ),
      },
      { primaryKey: 'id' },
    )

    const snapshot = createDesiredSchemaSnapshot({ ...context, schemas: [Records] })
    const [created, id] = snapshot.tables[0].columns
    expect(id.generation).toBe(
      context.dialect === 'sqlite' ? 'autoIncrement' : 'byDefault',
    )

    expect(created.databaseDefault).toEqual({
      kind: 'portableExpression',
      expression: 'currentTimestamp',
    })

    expect(checkDesiredSchemaCompatibility(snapshot, snapshot).comparison).toBe(
      'available',
    )
  },
)

function secrets(dialect: DesiredSchemaSnapshotOptions['dialect'], secret: string) {
  return defineTable(
    'secrets',
    {
      id: string(),
      token: pipe(
        string(),
        column({ databaseDefault: { kind: 'literal', value: secret } }),
      ),
      sql: pipe(
        string(),
        column({
          databaseDefault: {
            kind: 'dialectExpression',
            dialect,
            expression: "lower('" + secret + "')",
          },
        }),
      ),
      app: optional(string(), () => secret),
    },
    { primaryKey: 'id' },
  )
}

it.each(contexts)(
  'should keep $dialect literals and runtime inputs out of bytes and checksums',
  (context) => {
    const mapParamValue = vi.fn<() => string>(() => 'sensitive')
    const capture = (secret: string) => {
      const options = {
        ...context,
        schemas: [secrets(context.dialect, secret)],
        map: { mapParamValue },
        connector: { password: secret },
        params: [secret],
        policy: 'sync',
        grants: [secret],
        renames: [secret],
      }

      return createDesiredSchemaSnapshot(options)
    }

    const previous = capture('sensitive')
    const next = capture('rotated')
    const text = serializeDesiredSchemaSnapshot(previous)
    expect(text).not.toMatch(
      /sensitive|lower\(|policy|grants|renames|password|params|mapParamValue/,
    )

    expect(mapParamValue).not.toHaveBeenCalled()
    expect(serializeDesiredSchemaSnapshot(next)).toBe(text)
    expect(desiredSchemaChecksum(next)).toBe(desiredSchemaChecksum(previous))
    const columns = parseDesiredSchemaSnapshot(text).tables[0].columns
    expect(columns.find((c) => c.property === 'app')?.databaseDefault).toEqual({
      kind: 'none',
    })

    for (const property of ['token', 'sql']) {
      expect(columns.find((c) => c.property === property)?.databaseDefault).toEqual({
        kind: 'redacted',
        comparison: 'unavailable',
      })
    }

    expect(checkDesiredSchemaCompatibility(previous, next)).toEqual({
      declaredChangesCompatible: true,
      baselineScopeCompatible: true,
      comparison: 'unavailable',
      reasons: ['redactedDefault'],
    })
  },
)

it('should keep casts opaque even when catalog normalization strips them', () => {
  const capture = (expression: string) => {
    const databaseDefault = {
      kind: 'dialectExpression',
      dialect: 'postgresql',
      expression,
    } as const

    const Events = defineTable(
      'events',
      {
        id: string(),
        date: pipe(date(), column({ databaseDefault })),
      },
      { primaryKey: 'id' },
    )

    return createDesiredSchemaSnapshot({ ...postgres, schemas: [Events] })
  }

  const cast = capture('current_timestamp::"sensitive"')
  const bare = capture('CURRENT_TIMESTAMP')
  expect(serializeDesiredSchemaSnapshot(cast)).not.toContain('sensitive')

  expect(desiredSchemaChecksum(cast)).toBe(
    desiredSchemaChecksum(capture('current_timestamp::text')),
  )

  expect(desiredSchemaChecksum(cast)).not.toBe(desiredSchemaChecksum(bare))
  expect(checkDesiredSchemaCompatibility(cast, bare).comparison).toBe('unavailable')
})

it.each(contexts)(
  'should enforce $dialect name reservations across tables',
  (context) => {
    const Other = defineTable(
      'other',
      { id: string() },
      {
        primaryKey: 'id',
        indexes: [{ name: 'users', columns: ['id'] }],
      },
    )

    expect(() =>
      createDesiredSchemaSnapshot({ ...context, schemas: [Other, Users] }),
    ).toThrow(SchemaError)
  },
)

it('should normalize PostgreSQL aliases and retain the SQLite rowid distinction', () => {
  const capture = (context: (typeof contexts)[number], type: string) => {
    const physicalType = { postgresql: type, sqlite: type }
    const Rows = defineTable(
      'rows',
      { id: pipe(number(), column({ physicalType })) },
      { primaryKey: 'id' },
    )

    return desiredSchemaChecksum(
      createDesiredSchemaSnapshot({ ...context, schemas: [Rows] }),
    )
  }

  expect(capture(postgres, 'int4')).toBe(capture(postgres, 'integer'))
  expect(capture(sqlite, 'integer')).toBe(capture(sqlite, 'INTEGER'))
  expect(capture(sqlite, 'INT')).not.toBe(capture(sqlite, 'INTEGER'))
})

function assertSanitizedFailure(operation: () => unknown) {
  const result = attemptSync(operation)

  if (result.ok) throw new Error('unexpectedly accepted invalid snapshot')

  expect(result.error).toBeInstanceOf(SchemaError)
  expect(String(result.error)).not.toContain('sensitive')
  expect(JSON.stringify(result.error)).not.toContain('sensitive')
}

it.each(contexts)(
  'should sanitize $dialect lowering errors and reject invalid registrations',
  (context) => {
    assertSanitizedFailure(() =>
      createDesiredSchemaSnapshot({
        ...context,
        schemas: [secrets(context.dialect, "sensitive';--")],
      }),
    )

    const input = { ...context, schemas: [Users] }
    expect(() =>
      createDesiredSchemaSnapshot({ ...input, schemas: [Users, Users] }),
    ).toThrow(SchemaError)

    expect(() =>
      createDesiredSchemaSnapshot({
        ...input,
        schemas: [More],
        naming: { columns: () => 'same' },
      }),
    ).toThrow(SchemaError)

    expect(() =>
      createDesiredSchemaSnapshot({
        ...input,
        migrationOwnership: [{ kind: 'absentRelation', relation: { relation: 'users' } }],
      }),
    ).toThrow(SchemaError)

    expect(() =>
      createDesiredSchemaSnapshot({
        ...input,
        namespaceContext: { writableDefault: [] },
      }),
    ).toThrow(SchemaError)
  },
)

it.each(contexts)(
  'should allow ordinary $dialect column changes while distinguishing remaps',
  (context) => {
    const artifact = serializeDesiredSchemaSnapshot(
      createDesiredSchemaSnapshot({ ...context, schemas: [Users] }),
    )

    const previous = parseDesiredSchemaSnapshot(artifact)
    const current = createDesiredSchemaSnapshot({ ...context, schemas: [More] })
    const compatible = {
      declaredChangesCompatible: true,
      baselineScopeCompatible: true,
      comparison: 'available',
      reasons: [],
    }

    expect(checkDesiredSchemaCompatibility(previous, current)).toEqual(compatible)
    expect(checkDesiredSchemaCompatibility(current, previous)).toEqual(compatible)
    const renamed = createDesiredSchemaSnapshot({
      ...context,
      schemas: [Users],
      naming: { columns: () => 'user_id' },
    })

    expect(checkDesiredSchemaCompatibility(previous, renamed)).toMatchObject({
      declaredChangesCompatible: true,
      baselineScopeCompatible: false,
      reasons: ['columnMapping'],
    })
  },
)

it.each(contexts)(
  'should check effective $dialect authority beyond the registered tables',
  (context) => {
    const capture = (
      schemas: DesiredSchemaSnapshotOptions['schemas'],
      ...migrationOwnership: MigrationOwnershipDeclaration[]
    ) => createDesiredSchemaSnapshot({ ...context, schemas, migrationOwnership })

    const namespace = { kind: 'completeNamespace' } as const
    const empty = capture([], namespace)
    const registered = capture([Users], namespace)
    const explicit = capture([Users], namespace, {
      kind: 'relation',
      relation: Users,
      shape: 'complete',
    })

    expect(explicit).toEqual(registered)

    expect(
      checkDesiredSchemaCompatibility(empty, registered).baselineScopeCompatible,
    ).toBe(true)

    expect(
      checkDesiredSchemaCompatibility(registered, empty).baselineScopeCompatible,
    ).toBe(true)

    const additive = capture([Users], namespace, {
      kind: 'relation',
      relation: Users,
      shape: 'additive',
    })

    const tombstone = capture([], {
      kind: 'absentRelation',
      relation: { relation: 'users' },
    })

    for (const [before, after] of [
      [registered, additive],
      [registered, capture([Users])],
      [capture([]), capture([Users])],
      [capture([]), tombstone],
      [capture([]), empty],
    ]) {
      expect(checkDesiredSchemaCompatibility(before, after)).toMatchObject({
        declaredChangesCompatible: true,
        baselineScopeCompatible: false,
        reasons: ['ownership'],
      })
    }
  },
)

it('should distinguish the writable namespace, registration override and dialect', () => {
  const input = { ...postgres, schemas: [Users] }
  const previous = createDesiredSchemaSnapshot(input)
  const otherDatabase = createDesiredSchemaSnapshot({
    ...input,
    namespaceContext: {
      writableDefault: [
        { role: 'database', spelling: 'prod' },
        { role: 'schema', spelling: 'app' },
      ],
    },
  })

  const override = createDesiredSchemaSnapshot({
    ...input,
    defaultNamespace: [{ role: 'schema', spelling: 'secondary' }],
  })

  expect(override.tables[0].identity.namespace[1].identifier.spelling).toBe('secondary')
  const otherDialect = createDesiredSchemaSnapshot({ ...sqlite, schemas: [Users] })
  for (const [next, reason] of [
    [otherDatabase, 'namespaceContext'],
    [override, 'registrationDefault'],
    [otherDialect, 'dialect'],
  ] as const) {
    const result = checkDesiredSchemaCompatibility(previous, next)
    expect(result.declaredChangesCompatible).toBe(false)
    expect(result.baselineScopeCompatible).toBe(false)
    expect(result.reasons).toContain(reason)
  }
})

it.each(contexts)(
  'should refuse untrusted $dialect files instead of defaulting to an empty schema',
  (context) => {
    const snapshot = createDesiredSchemaSnapshot({ ...context, schemas: [Users] })
    const text = serializeDesiredSchemaSnapshot(snapshot)
    const [table] = snapshot.tables
    const [id] = table.columns
    const invalidTables = [
      { ...table, columns: [id, id] },
      { ...table, primaryKey: [] },
      { ...table, primaryKey: [{ spelling: 'missing', comparisonKey: 'missing' }] },
      { ...table, columns: [{ ...id, notNull: false }] },
      {
        ...table,
        columns: [{ ...id, identifier: { ...id.identifier, comparisonKey: 'forged' } }],
      },
      { ...table, columns: [{ ...id, dataType: "TEXT DEFAULT 'sensitive'" }] },
      {
        ...table,
        columns: [{ ...id, databaseDefault: { kind: 'literal', value: 'sensitive' } }],
      },
    ]

    for (const invalid of [
      'null',
      '{sensitive',
      '{}',
      text + ' ',
      '{"formatVersion":1,' + text.slice(1),
      JSON.stringify({ ...snapshot, formatVersion: 2 }),
      JSON.stringify({ ...snapshot, dialect: 'unknown' }),
      JSON.stringify({
        ...snapshot,
        profile: { ...snapshot.profile, identityAdapter: 'other' },
      }),
      JSON.stringify({ ...snapshot, tables: [table, table] }),
      JSON.stringify({
        ...snapshot,
        ownership: { ...snapshot.ownership, absentRelations: [table.identity] },
      }),
      ...invalidTables.map((item) => JSON.stringify({ ...snapshot, tables: [item] })),
    ])
      assertSanitizedFailure(() => parseDesiredSchemaSnapshot(invalid))

    const extra = { ...snapshot, sensitive: 'sensitive' }
    assertSanitizedFailure(() => serializeDesiredSchemaSnapshot(extra))
    assertSanitizedFailure(() => desiredSchemaChecksum(extra))
    assertSanitizedFailure(() => checkDesiredSchemaCompatibility(snapshot, extra))
  },
)

it.each(contexts)(
  'should reject forged $dialect index and foreign key definitions',
  (context) => {
    const snapshot = createDesiredSchemaSnapshot({ ...context, ...registration(false) })
    const [child, parent] = snapshot.tables
    const forged = { spelling: 'forged', comparisonKey: 'forged' }
    const indexes = child.indexes.map((index) =>
      index.origin === 'generated' ? { ...index, name: forged } : index,
    )

    const columns = child.columns.map((source) =>
      source.reference
        ? { ...source, reference: { ...source.reference, column: forged } }
        : source,
    )

    for (const table of [
      { ...child, indexes },
      { ...child, columns },
    ]) {
      const text = JSON.stringify({ ...snapshot, tables: [table, parent] })
      expect(() => parseDesiredSchemaSnapshot(text)).toThrow(SchemaError)
    }
  },
)
