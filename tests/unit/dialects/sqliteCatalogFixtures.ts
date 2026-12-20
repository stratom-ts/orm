import type { CatalogExecutor, CatalogRequest } from '@/dialects'
import { sqliteCatalog as nativeSqliteCatalog } from '@/dialects/sqlite/catalog'

// Keep relation-specific fixture mutations; native integration tests execute the batched SQL itself.
const fixtureMetadataSql = {
  pragma_index_xinfo:
    'select seqno, cid, name, "desc", coll, "key" from pragma_index_xinfo(?, ?) order by seqno, cid, name',
  pragma_table_xinfo:
    'select cid, name, type, "notnull" as column_notnull, dflt_value, pk, hidden from pragma_table_xinfo(?, ?) order by cid, name',
  pragma_index_list:
    'select seq, name, "unique", origin, partial from pragma_index_list(?, ?) order by seq, name',
  pragma_foreign_key_list:
    'select id, seq, "table", "from", "to", on_update, on_delete, "match" from pragma_foreign_key_list(?, ?) order by id, seq',
}

/** Packs relation-specific fixture responses into the native batch ownership envelope. */
function batchedFixtureExecutor(executor: CatalogExecutor): CatalogExecutor {
  return {
    async execute(query) {
      if (!query.sql.startsWith('with requested(')) return executor.execute(query)

      const entry = Object.entries(fixtureMetadataSql).find(([pragma]) =>
        query.sql.includes(`join ${pragma}(`),
      )

      if (!entry) throw new Error('Unexpected SQLite fixture batch')

      const rows: unknown[] = []
      for (const table of query.params) {
        const observed = await executor.execute({
          sql: entry[1],
          params: [table, 'main'],
        })

        rows.push(
          ...observed.map((row) => ({
            ...(row as Record<string, unknown>),
            catalog_table: table,
          })),
        )
      }

      return rows
    },
  }
}

const sqliteCatalog: typeof nativeSqliteCatalog = {
  introspectCatalog(executor, request) {
    return nativeSqliteCatalog.introspectCatalog(
      batchedFixtureExecutor(executor),
      request,
    )
  },
}

const executeSqliteCatalogFixtureRows = [
  {
    id: 0,
    seq: 0,
    table: 'PARENT',
    from: 'PA',
    to: 'ID',
    on_update: 'NO ACTION',
    on_delete: 'CASCADE',
    match: 'NONE',
  },
  {
    id: 1,
    seq: 0,
    table: 'parent',
    from: 'pa',
    to: 'V',
    on_update: 'RESTRICT',
    on_delete: 'SET NULL',
    match: 'NONE',
  },
]

const executeSqliteFixtureData = [
  {
    id: 0,
    seq: 0,
    table: 'parent',
    from: 'pa',
    to: 'id',
    on_update: 'CASCADE',
    on_delete: 'SET NULL',
    match: 'NONE',
  },
  {
    id: 0,
    seq: 1,
    table: 'parent',
    from: 'pb',
    to: 'v',
    on_update: 'CASCADE',
    on_delete: 'SET NULL',
    match: 'NONE',
  },
]

const fixtureIndexListData = [
  {
    seq: 0,
    name: 'parent_n',
    unique: 0,
    origin: 'c',
    partial: 0,
  },
  { seq: 1, name: 'u_auto', unique: 1, origin: 'u', partial: 0 },
  { seq: 2, name: 'u_auto2', unique: 1, origin: 'u', partial: 0 },
  {
    seq: 3,
    name: 'rich_desc',
    unique: 0,
    origin: 'c',
    partial: 0,
  },
  {
    seq: 4,
    name: 'rich_partial',
    unique: 0,
    origin: 'c',
    partial: 1,
  },
  {
    seq: 5,
    name: 'rich_expr',
    unique: 0,
    origin: 'c',
    partial: 0,
  },
  {
    seq: 6,
    name: 'rich_coll',
    unique: 0,
    origin: 'c',
    partial: 0,
  },
]

const fixtureSchemaRowsSchema = [
  {
    type: 'table',
    name: 'parent',
    tbl_name: 'parent',
    sql: "CREATE TABLE parent(id INTEGER PRIMARY KEY AUTOINCREMENT, v VARCHAR(12) DEFAULT 'safe' UNIQUE, b BLOB DEFAULT TRUE UNIQUE, r DOUBLE, d DECIMAL(10,2) DEFAULT (lower('x')))",
  },
  {
    type: 'table',
    name: 'child',
    tbl_name: 'child',
    sql: 'CREATE TABLE child(id INTEGER PRIMARY KEY, pa INTEGER, pb INTEGER, FOREIGN KEY(pa,pb) REFERENCES parent(id,v) ON UPDATE CASCADE ON DELETE SET NULL)',
  },
  {
    type: 'table',
    name: 'wr',
    tbl_name: 'wr',
    sql: 'CREATE TABLE wr(id TEXT PRIMARY KEY) WITHOUT ROWID',
  },
  {
    type: 'table',
    name: 'wr_auto',
    tbl_name: 'wr_auto',
    sql: 'CREATE TABLE wr_auto(a TEXT, b TEXT, PRIMARY KEY(a,b)) WITHOUT ROWID',
  },
  {
    type: 'table',
    name: 'pk_desc',
    tbl_name: 'pk_desc',
    sql: 'CREATE TABLE pk_desc(id INTEGER PRIMARY KEY DESC)',
  },
  {
    type: 'table',
    name: 'strict_t',
    tbl_name: 'strict_t',
    sql: 'CREATE TABLE strict_t(id INTEGER) STRICT',
  },
  {
    type: 'table',
    name: 'generated_t',
    tbl_name: 'generated_t',
    sql: 'CREATE TABLE generated_t(base INTEGER, derived INTEGER GENERATED ALWAYS AS (base * 2) VIRTUAL)',
  },
  { type: 'view', name: 'v', tbl_name: 'v', sql: 'CREATE VIEW v AS SELECT 1' },
  {
    type: 'table',
    name: 'simple',
    tbl_name: 'simple',
    sql: 'CREATE TABLE simple(id INTEGER PRIMARY KEY)',
  },
  {
    type: 'table',
    name: 'virt',
    tbl_name: 'virt',
    sql: 'CREATE VIRTUAL TABLE virt USING fts5(body)',
  },
  { type: 'table', name: 'virt_shadow', tbl_name: 'virt_shadow', sql: null },
  {
    type: 'index',
    name: 'parent_n',
    tbl_name: 'parent',
    sql: 'CREATE INDEX parent_n ON parent(v)',
  },
  {
    type: 'index',
    name: 'rich_desc',
    tbl_name: 'parent',
    sql: 'CREATE INDEX rich_desc ON parent(v DESC)',
  },
  {
    type: 'index',
    name: 'rich_partial',
    tbl_name: 'parent',
    sql: 'CREATE INDEX rich_partial ON parent(v) WHERE v IS NOT NULL',
  },
  {
    type: 'index',
    name: 'rich_expr',
    tbl_name: 'parent',
    sql: 'CREATE INDEX rich_expr ON parent(lower(v))',
  },
  {
    type: 'index',
    name: 'rich_coll',
    tbl_name: 'parent',
    sql: 'CREATE INDEX rich_coll ON parent(v COLLATE NOCASE)',
  },
  {
    type: 'trigger',
    name: 'parent_trg',
    tbl_name: 'parent',
    sql: 'CREATE TRIGGER parent_trg AFTER INSERT ON parent BEGIN SELECT 1; END',
  },
]

const fixtureColumnRowsXinfo = {
  parent: [
    {
      cid: 0,
      name: 'id',
      type: 'INTEGER',
      notnull: 0,
      dflt_value: null,
      pk: 1,
      hidden: 0,
    },
    {
      cid: 1,
      name: 'v',
      type: 'VARCHAR(12)',
      notnull: 0,
      dflt_value: "'safe'",
      pk: 0,
      hidden: 0,
    },
    {
      cid: 2,
      name: 'b',
      type: 'BLOB',
      notnull: 0,
      dflt_value: 'TRUE',
      pk: 0,
      hidden: 0,
    },
    {
      cid: 3,
      name: 'r',
      type: 'DOUBLE',
      notnull: 0,
      dflt_value: null,
      pk: 0,
      hidden: 0,
    },
    {
      cid: 4,
      name: 'd',
      type: 'DECIMAL(10,2)',
      notnull: 0,
      dflt_value: "(lower('x'))",
      pk: 0,
      hidden: 0,
    },
  ],
  simple: [
    {
      cid: 0,
      name: 'id',
      type: 'INTEGER',
      notnull: 0,
      dflt_value: null,
      pk: 1,
      hidden: 0,
    },
  ],
  child: [
    {
      cid: 0,
      name: 'id',
      type: 'INTEGER',
      notnull: 0,
      dflt_value: null,
      pk: 1,
      hidden: 0,
    },
    {
      cid: 1,
      name: 'pa',
      type: 'INTEGER',
      notnull: 0,
      dflt_value: null,
      pk: 0,
      hidden: 0,
    },
    {
      cid: 2,
      name: 'pb',
      type: 'INTEGER',
      notnull: 0,
      dflt_value: null,
      pk: 0,
      hidden: 0,
    },
  ],
  wr: [
    {
      cid: 0,
      name: 'id',
      type: 'TEXT',
      notnull: 1,
      dflt_value: null,
      pk: 1,
      hidden: 0,
    },
  ],
  wr_auto: [
    { cid: 0, name: 'a', type: 'TEXT', notnull: 1, dflt_value: null, pk: 1, hidden: 0 },
    { cid: 1, name: 'b', type: 'TEXT', notnull: 1, dflt_value: null, pk: 2, hidden: 0 },
  ],
  pk_desc: [
    {
      cid: 0,
      name: 'id',
      type: 'INTEGER',
      notnull: 0,
      dflt_value: null,
      pk: 1,
      hidden: 0,
    },
  ],
  strict_t: [
    {
      cid: 0,
      name: 'id',
      type: 'INTEGER',
      notnull: 0,
      dflt_value: null,
      pk: 0,
      hidden: 0,
    },
  ],
  generated_t: [
    {
      cid: 0,
      name: 'base',
      type: 'INTEGER',
      notnull: 0,
      dflt_value: null,
      pk: 0,
      hidden: 0,
    },
    {
      cid: 1,
      name: 'derived',
      type: 'INTEGER',
      notnull: 0,
      dflt_value: null,
      pk: 0,
      hidden: 2,
    },
  ],
  virt: [
    { cid: 0, name: 'body', type: '', notnull: 0, dflt_value: null, pk: 0, hidden: 1 },
  ],
  virt_shadow: [
    { cid: 0, name: 'body', type: '', notnull: 0, dflt_value: null, pk: 0, hidden: 2 },
  ],
}

const request: CatalogRequest = {
  relations: [],
  absentRelations: [],
  completeNamespaces: [[{ role: 'database', spelling: 'main' }]],
}

type FixtureOptions = {
  reverse?: boolean
  version?: string
  malformed?: string
  race?: string
  quotedName?: string
  quotedIndexName?: string
  namedConstraint?: boolean
  checkConstraint?: boolean
  triggerNameCollision?: boolean
  viewTrigger?: boolean
  withoutOpaqueDependencies?: boolean
  crossTableTrigger?: boolean
  richerClause?: 'collate' | 'conflict' | 'deferrable' | 'initially'
  scannerDecoys?: boolean
  simpleForeignKey?: boolean
  opaqueDefault?: boolean
  richUniqueIndex?: boolean
  matchClause?: boolean
}

/**
 * Builds SQLite constraint definitions and applies requested reference and default
 * variations.
 *
 * @param options - Fixture controls for outcomes, observed calls, and failure
 *   scenarios.
 *
 * @returns SQLite constraint definitions and applies requested reference and default
 *   variations.
 */
function createSqliteConstraintRows(options: FixtureOptions) {
  const schema = structuredClone(fixtureSchemaRowsSchema)

  if (options.namedConstraint)
    schema[0].sql =
      "CREATE TABLE parent(id INTEGER, v VARCHAR(12) DEFAULT 'safe', b BLOB DEFAULT TRUE, r DOUBLE, d DECIMAL(10,2) DEFAULT (lower('x')), CONSTRAINT named_pk PRIMARY KEY(id), CONSTRAINT named_u UNIQUE(v), UNIQUE(b))"

  if (options.namedConstraint)
    schema[1].sql =
      'CREATE TABLE child(id INTEGER PRIMARY KEY, pa INTEGER, pb INTEGER, CONSTRAINT named_fk FOREIGN KEY(pa,pb) REFERENCES parent(id,v) ON UPDATE CASCADE ON DELETE SET NULL)'

  if (options.simpleForeignKey)
    schema[1].sql =
      'CREATE TABLE child(id INTEGER PRIMARY KEY, pa INTEGER, pb INTEGER, FOREIGN KEY(pa) REFERENCES parent(id) ON UPDATE CASCADE ON DELETE SET NULL)'

  if (options.matchClause) schema[1].sql = `${schema[1].sql!.slice(0, -1)} MATCH FULL)`

  if (options.richUniqueIndex)
    schema.find((entry) => entry.name === 'simple')!.sql =
      'CREATE TABLE simple(id INTEGER PRIMARY KEY, value TEXT, UNIQUE(value DESC))'

  if (options.opaqueDefault)
    schema.find((entry) => entry.name === 'simple')!.sql =
      'CREATE TABLE simple(id INTEGER PRIMARY KEY, value TEXT DEFAULT (random()))'

  if (options.checkConstraint)
    schema[0].sql = `${schema[0].sql!.slice(0, -1)}, CHECK (b IS NULL OR b = 1))`

  return schema
}

/**
 * Applies quoted names and richer native clauses used to check unsupported catalog
 * semantics.
 *
 * @param options - Fixture controls for outcomes, observed calls, and failure
 *   scenarios.
 * @param schema - Valibot schema used to read validation, storage, and metadata facts.
 */
function applySqliteSchemaClauses(
  options: FixtureOptions,
  schema: (
    | { type: string; name: string; tbl_name: string; sql: string }
    | { type: string; name: string; tbl_name: string; sql: null }
  )[],
) {
  if (options.richerClause === 'collate')
    schema.find((entry) => entry.name === 'simple')!.sql =
      'CREATE TABLE simple(id INTEGER COLLATE NOCASE PRIMARY KEY)'

  if (options.richerClause === 'conflict')
    schema.find((entry) => entry.name === 'simple')!.sql =
      'CREATE TABLE simple(id INTEGER PRIMARY KEY ON CONFLICT REPLACE)'

  if (options.richerClause === 'deferrable')
    schema[1].sql = `${schema[1].sql!.slice(0, -1)} DEFERRABLE)`

  if (options.richerClause === 'initially')
    schema[1].sql = `${schema[1].sql!.slice(0, -1)} DEFERRABLE INITIALLY DEFERRED)`

  if (options.scannerDecoys) {
    schema.find((entry) => entry.name === 'simple')!.sql =
      "CREATE TABLE simple(id INTEGER PRIMARY KEY DEFAULT 'COLLATE ON CONFLICT DEFERRABLE INITIALLY') /* COLLATE ON CONFLICT DEFERRABLE INITIALLY */"
  }

  if (options.quotedName !== undefined)
    schema.push({
      type: 'table',
      name: options.quotedName,
      tbl_name: options.quotedName,
      sql: `CREATE TABLE "${options.quotedName.replaceAll('"', '""')}" ("value" TEXT)`,
    })

  if (options.quotedName !== undefined && options.quotedIndexName !== undefined)
    schema.push({
      type: 'index',
      name: options.quotedIndexName,
      tbl_name: options.quotedName,
      sql: `CREATE INDEX "${options.quotedIndexName.replaceAll('"', '""')}" ON "${options.quotedName.replaceAll('"', '""')}" ("value")`,
    })
}

/**
 * Builds native sqlite_schema rows with the requested table, index, and dependency
 * variations.
 *
 * @param options - Fixture controls for outcomes, observed calls, and failure
 *   scenarios.
 *
 * @returns Native sqlite_schema rows with the requested table, index, and dependency
 *   variations.
 */
function fixtureSchemaRows(options: FixtureOptions) {
  let schema = createSqliteConstraintRows(options)

  if (options.triggerNameCollision)
    schema.push({
      type: 'trigger',
      name: 'parent',
      tbl_name: 'parent',
      sql: 'CREATE TRIGGER parent AFTER INSERT ON parent BEGIN SELECT 1; END',
    })

  if (options.viewTrigger)
    schema.push({
      type: 'trigger',
      name: 'view_trigger',
      tbl_name: 'v',
      sql: 'CREATE TRIGGER view_trigger INSTEAD OF INSERT ON v BEGIN SELECT 1; END',
    })

  if (options.withoutOpaqueDependencies)
    schema = schema.filter((entry) => entry.type !== 'view' && entry.type !== 'trigger')

  if (options.crossTableTrigger)
    schema.push({
      type: 'trigger',
      name: 'cross_table_trigger',
      tbl_name: 'parent',
      sql: 'CREATE TRIGGER cross_table_trigger AFTER UPDATE ON parent BEGIN UPDATE child SET pa = new.id; END',
    })

  applySqliteSchemaClauses(options, schema)

  return schema
}

/**
 * Builds native column observations with the selected schema variations.
 *
 * @param options - Fixture controls for outcomes, observed calls, and failure
 *   scenarios.
 *
 * @returns Native column observations with the selected schema variations.
 */
function fixtureColumnRows(options: FixtureOptions): Record<string, unknown[]> {
  const xinfo: Record<string, unknown[]> = structuredClone(fixtureColumnRowsXinfo)

  if (options.quotedName !== undefined)
    xinfo[options.quotedName] = [
      {
        cid: 0,
        name: 'value',
        type: 'TEXT',
        notnull: 0,
        dflt_value: null,
        pk: 0,
        hidden: 0,
      },
    ]

  if (options.opaqueDefault || options.richUniqueIndex)
    xinfo.simple.push({
      cid: 1,
      name: 'value',
      type: 'TEXT',
      notnull: 0,
      dflt_value: options.opaqueDefault ? '(random())' : null,
      pk: 0,
      hidden: 0,
    })

  if (options.scannerDecoys) {
    const simpleColumn = xinfo.simple[0] as Record<string, unknown>
    simpleColumn.dflt_value = "'COLLATE ON CONFLICT DEFERRABLE INITIALLY'"
  }

  return xinfo
}

/**
 * Builds SQLite table-list observations with the requested native options.
 *
 * @param options - Fixture controls for outcomes, observed calls, and failure
 *   scenarios.
 *
 * @returns SQLite table-list observations with the requested native options.
 */
function fixtureTableRows(options: FixtureOptions) {
  let tables = [
    { schema: 'main', name: 'parent', type: 'table', ncol: 5, wr: 0, strict: 0 },
    { schema: 'main', name: 'child', type: 'table', ncol: 3, wr: 0, strict: 0 },
    { schema: 'main', name: 'wr', type: 'table', ncol: 1, wr: 1, strict: 0 },
    { schema: 'main', name: 'wr_auto', type: 'table', ncol: 2, wr: 1, strict: 0 },
    { schema: 'main', name: 'pk_desc', type: 'table', ncol: 1, wr: 0, strict: 0 },
    { schema: 'main', name: 'strict_t', type: 'table', ncol: 1, wr: 0, strict: 1 },
    { schema: 'main', name: 'generated_t', type: 'table', ncol: 2, wr: 0, strict: 0 },
    { schema: 'main', name: 'v', type: 'view', ncol: 1, wr: 0, strict: 0 },
    { schema: 'main', name: 'virt', type: 'virtual', ncol: 1, wr: 0, strict: 0 },
    { schema: 'main', name: 'virt_shadow', type: 'shadow', ncol: 1, wr: 0, strict: 0 },
    {
      schema: 'main',
      name: 'simple',
      type: 'table',
      ncol: options.opaqueDefault || options.richUniqueIndex ? 2 : 1,
      wr: 0,
      strict: 0,
    },
  ]

  if (options.withoutOpaqueDependencies)
    tables = tables.filter((table) => table.type !== 'view')

  if (options.quotedName !== undefined)
    tables.push({
      schema: 'main',
      name: options.quotedName,
      type: 'table',
      ncol: 1,
      wr: 0,
      strict: 0,
    })

  return tables
}

/**
 * Builds native index-list rows for the requested table and test variation.
 *
 * @param p - Parameters supplied to the native fixture SQL call.
 * @param options - Fixture controls for outcomes, observed calls, and failure
 *   scenarios.
 *
 * @returns Native index-list rows for the requested table and test variation.
 */
function fixtureIndexList(p: readonly unknown[], options: FixtureOptions): unknown[] {
  return p[0] === options.quotedName && options.quotedIndexName !== undefined
    ? [
        {
          seq: 0,
          name: options.quotedIndexName,
          unique: 0,
          origin: 'c',
          partial: 0,
        },
      ]
    : p[0] === 'parent'
      ? structuredClone(fixtureIndexListData)
      : p[0] === 'pk_desc'
        ? [
            {
              seq: 0,
              name: 'pk_desc_auto',
              unique: 1,
              origin: 'pk',
              partial: 0,
            },
          ]
        : p[0] === 'wr' || p[0] === 'wr_auto'
          ? [
              {
                seq: 0,
                name: `${p[0]}_auto`,
                unique: 1,
                origin: 'pk',
                partial: 0,
              },
            ]
          : []
}

/**
 * Injects malformed column and foreign-key fields into otherwise valid native
 * observations.
 *
 * @param rows - Ordered native observations or result rows to process.
 * @param query - Compiled SQL and ordered parameter bindings for the current physical
 *   call.
 * @param options - Fixture controls for outcomes, observed calls, and failure
 *   scenarios.
 *
 * @returns Native rows after injecting the requested malformed member fields.
 */
function malformedMemberRows(
  rows: unknown[],
  query: Parameters<CatalogExecutor['execute']>[0],
  options: FixtureOptions,
): unknown[] {
  if (options.malformed === 'xinfo-missing-name' && query.sql.includes('table_xinfo'))
    rows = rows.map((row) => {
      const { name: _name, ...rest } = row as Record<string, unknown>

      return rest
    })

  if (options.malformed === 'fk-wrong-target' && query.sql.includes('foreign_key_list'))
    rows = rows.map((row) => ({ ...(row as Record<string, unknown>), to: 42 }))

  if (options.malformed === 'xinfo-gap' && query.sql.includes('table_xinfo'))
    rows = rows.map((row) => ({ ...(row as Record<string, unknown>), cid: 1 }))

  if (options.malformed === 'ncol' && query.sql.includes('table_list'))
    rows = rows.map((row) => ({ ...(row as Record<string, unknown>), ncol: 99 }))

  if (query.sql.includes('table_xinfo') && query.params[0] === 'parent')
    rows = rows.map((row) => {
      const column = row as Record<string, unknown>

      if (column.name !== 'v') return row

      if (options.malformed === 'native-column-type') return { ...column, type: 'TEXT' }

      if (options.malformed === 'native-column-not-null')
        return { ...column, column_notnull: 1 }

      if (options.malformed === 'native-column-default')
        return { ...column, dflt_value: "'changed'" }

      return row
    })

  if (
    options.malformed === 'native-column-generated' &&
    query.sql.includes('table_xinfo') &&
    query.params[0] === 'generated_t'
  )
    rows = rows.map((row) =>
      (row as Record<string, unknown>).name === 'derived'
        ? { ...(row as Record<string, unknown>), hidden: 3 }
        : row,
    )

  if (options.malformed === 'fk-duplicate' && query.sql.includes('foreign_key_list'))
    rows = [
      ...rows,
      ...(rows as Record<string, unknown>[]).map((row) => ({ ...row, seq: 0 })),
    ]

  if (options.malformed === 'fk-source' && query.sql.includes('foreign_key_list'))
    rows = rows.map((row) => ({
      ...(row as Record<string, unknown>),
      from: 'missing_source',
    }))

  return rows
}

/**
 * Injects conflicting relation names, kinds, and definitions into native schema
 * observations.
 *
 * @param options - Fixture controls for outcomes, observed calls, and failure
 *   scenarios.
 * @param query - Compiled SQL and ordered parameter bindings for the current physical
 *   call.
 * @param rows - Ordered native observations or result rows to process.
 *
 * @returns Native rows after injecting schema inventory conflicts.
 */
function malformedSchemaRows(
  options: FixtureOptions,
  query: { sql: string; params: readonly unknown[] },
  rows: unknown[],
) {
  if (
    options.malformed === 'schema-case-duplicate' &&
    query.sql.includes('sqlite_schema')
  )
    rows = [
      ...rows,
      {
        type: 'table',
        name: 'PARENT',
        tbl_name: 'PARENT',
        sql: 'CREATE TABLE PARENT(id INTEGER)',
      },
    ]

  if (options.malformed === 'schema-unknown-type' && query.sql.includes('sqlite_schema'))
    rows = rows.map((row, index) =>
      index === 0 ? { ...(row as Record<string, unknown>), type: 'mystery' } : row,
    )

  if (
    options.malformed === 'schema-relation-name-mismatch' &&
    query.sql.includes('sqlite_schema')
  )
    rows = rows.map((row) =>
      (row as Record<string, unknown>).name === 'parent'
        ? { ...(row as Record<string, unknown>), tbl_name: 'other' }
        : row,
    )

  if (
    options.malformed === 'schema-view-type-mismatch' &&
    query.sql.includes('sqlite_schema')
  )
    rows = rows.map((row) =>
      (row as Record<string, unknown>).name === 'v'
        ? { ...(row as Record<string, unknown>), type: 'table' }
        : row,
    )

  return rows
}

/**
 * Injects malformed database, relation, or member evidence for fail-closed catalog
 * tests.
 *
 * @param rows - Ordered native observations or result rows to process.
 * @param query - Compiled SQL and ordered parameter bindings for the current physical
 *   call.
 * @param options - Fixture controls for outcomes, observed calls, and failure
 *   scenarios.
 *
 * @returns Native rows after injecting the requested invalid catalog evidence.
 */
function malformedFixtureRows(
  rows: unknown[],
  query: Parameters<CatalogExecutor['execute']>[0],
  options: FixtureOptions,
): unknown[] {
  if (options.malformed === 'duplicate' && query.sql.includes('database_list'))
    rows = [...rows, ...rows]

  rows = malformedSchemaRows(options, query, rows)

  if (options.malformed === 'table-case-duplicate' && query.sql.includes('table_list'))
    rows = [
      ...rows,
      { schema: 'MAIN', name: 'PARENT', type: 'table', ncol: 5, wr: 0, strict: 0 },
    ]

  if (options.malformed === 'table-unlisted-database' && query.sql.includes('table_list'))
    rows = [
      ...rows,
      { schema: 'ghost', name: 'outside', type: 'table', ncol: 1, wr: 0, strict: 0 },
    ]

  if (query.sql.includes('table_list'))
    rows = rows.map((row) => {
      const table = row as Record<string, unknown>

      if (table.name === 'parent' && options.malformed === 'table-name-nul')
        return { ...table, name: 'parent\0bad' }

      if (table.name === 'parent' && options.malformed === 'table-name-surrogate')
        return { ...table, name: 'parent\ud800bad' }

      if (options.malformed === 'native-table-strict' && table.name === 'strict_t')
        return { ...table, strict: 0 }

      if (options.malformed === 'native-table-without-rowid' && table.name === 'wr')
        return { ...table, wr: 0 }

      if (options.malformed === 'native-table-virtual' && table.name === 'virt')
        return { ...table, type: 'table' }

      return row
    })

  if (options.malformed === 'database-wrong-type' && query.sql.includes('database_list'))
    rows = rows.map((row) => ({ ...(row as Record<string, unknown>), name: 42 }))

  return malformedMemberRows(rows, query, options)
}

/**
 * Injects schema and index-list disagreements into native index inventory.
 *
 * @param options - Fixture controls for outcomes, observed calls, and failure
 *   scenarios.
 * @param query - Compiled SQL and ordered parameter bindings for the current physical
 *   call.
 * @param p - Parameters supplied to the native fixture SQL call.
 * @param rows - Ordered native observations or result rows to process.
 *
 * @returns Native rows after injecting index inventory disagreements.
 */
function malformedIndexInventory(
  options: FixtureOptions,
  query: { sql: string; params: readonly unknown[] },
  p: readonly unknown[],
  rows: unknown[],
) {
  if (
    options.malformed === 'missing-index-schema' &&
    query.sql.includes('index_list') &&
    p[0] === 'parent'
  )
    rows = [
      ...rows,
      { seq: 7, name: 'missing_schema_idx', unique: 0, origin: 'c', partial: 0 },
    ]

  if (
    options.malformed === 'schema-index-missing-list' &&
    query.sql.includes('sqlite_schema')
  )
    rows = [
      ...rows,
      {
        type: 'index',
        name: 'missing_list_idx',
        tbl_name: 'parent',
        sql: 'CREATE INDEX missing_list_idx ON parent(v)',
      },
    ]

  return rows
}

/**
 * Injects invalid native index-member and inventory evidence.
 *
 * @param rows - Ordered native observations or result rows to process.
 * @param query - Compiled SQL and ordered parameter bindings for the current physical
 *   call.
 * @param options - Fixture controls for outcomes, observed calls, and failure
 *   scenarios.
 *
 * @returns Native rows after injecting invalid index-member evidence.
 */
function malformedIndexDetails(
  rows: unknown[],
  query: Parameters<CatalogExecutor['execute']>[0],
  options: FixtureOptions,
): unknown[] {
  const p = query.params

  if (
    options.malformed === 'index-xinfo-wrong-flag' &&
    query.sql.includes('index_xinfo') &&
    p[0] === 'parent_n'
  )
    rows = rows.map((row) => ({ ...(row as Record<string, unknown>), desc: 2 }))

  if (
    options.malformed === 'native-index-semantics' &&
    query.sql.includes('index_xinfo') &&
    p[0] === 'rich_desc'
  )
    rows = rows.map((row) => ({ ...(row as Record<string, unknown>), desc: 0 }))

  if (
    options.malformed === 'index-xinfo-expression' &&
    query.sql.includes('index_xinfo') &&
    p[0] === 'parent_n'
  )
    rows = rows.map((row) => ({
      ...(row as Record<string, unknown>),
      cid: -2,
      name: 'not-null-for-expression',
    }))

  if (
    options.malformed === 'index-xinfo-auxiliary' &&
    query.sql.includes('index_xinfo') &&
    p[0] === 'parent_n'
  )
    rows = [...rows, { seqno: 1, cid: -2, name: null, desc: 0, coll: null, key: 0 }]

  rows = malformedIndexInventory(options, query, p, rows)

  return rows
}

/**
 * Injects invalid index flags, origins, or member fields into native observations.
 *
 * @param rows - Ordered native observations or result rows to process.
 * @param query - Compiled SQL and ordered parameter bindings for the current physical
 *   call.
 * @param options - Fixture controls for outcomes, observed calls, and failure
 *   scenarios.
 *
 * @returns Native rows after injecting invalid index metadata.
 */
function malformedIndexRows(
  rows: unknown[],
  query: Parameters<CatalogExecutor['execute']>[0],
  options: FixtureOptions,
): unknown[] {
  if (options.malformed === 'index-invalid-origin' && query.sql.includes('index_list'))
    rows = rows.map((row) =>
      (row as Record<string, unknown>).name === 'parent_n'
        ? { ...(row as Record<string, unknown>), origin: 'unknown' }
        : row,
    )

  if (options.malformed === 'index-invalid-flags' && query.sql.includes('index_list'))
    rows = rows.map((row) =>
      (row as Record<string, unknown>).name === 'u_auto'
        ? { ...(row as Record<string, unknown>), unique: 0 }
        : row,
    )

  if (options.malformed === 'index-wrong-shape' && query.sql.includes('index_list'))
    rows = rows.map((row) =>
      (row as Record<string, unknown>).name === 'parent_n'
        ? { ...(row as Record<string, unknown>), unique: 'true' }
        : row,
    )

  if (options.malformed === 'native-index-partial' && query.sql.includes('index_list'))
    rows = rows.map((row) =>
      (row as Record<string, unknown>).name === 'rich_partial'
        ? { ...(row as Record<string, unknown>), partial: 0 }
        : row,
    )

  return malformedIndexDetails(rows, query, options)
}

/**
 * Creates an empty SQLite catalog executor with the selected native version.
 *
 * @param version - Native server-version spelling used to choose catalog capabilities.
 *
 * @returns An empty SQLite catalog executor with the selected native version.
 */
const emptyFixture = (version = '3.37.0'): CatalogExecutor => ({
  /** Executes fixture SQL with the configured native observations. */
  execute: async (query) =>
    query.sql.includes('sqlite_version')
      ? [{ version }]
      : query.sql.includes('database_list')
        ? [{ seq: 0, name: 'main', file: '' }]
        : query.sql.includes('table_list')
          ? []
          : query.sql.includes('sqlite_schema')
            ? []
            : [],
})

const quotedIndexInfoRows = [
  {
    seqno: 0,
    cid: 0,
    name: 'value',
    desc: 0,
    coll: 'BINARY',
    key: 1,
  },
]

const indexInfoRows: Record<string, unknown[]> = {
  pk_desc_auto: [{ seqno: 0, cid: 0, name: 'id', desc: 1, coll: 'BINARY', key: 1 }],
  parent_n: [
    {
      seqno: 0,
      cid: 1,
      name: 'v',
      desc: 0,
      coll: 'BINARY',
      key: 1,
    },
  ],
  rich_desc: [
    {
      seqno: 0,
      cid: 1,
      name: 'v',
      desc: 1,
      coll: 'BINARY',
      key: 1,
    },
  ],
  rich_partial: [
    {
      seqno: 0,
      cid: 1,
      name: 'v',
      desc: 0,
      coll: 'BINARY',
      key: 1,
    },
  ],
  rich_expr: [
    {
      seqno: 0,
      cid: -2,
      name: null,
      desc: 0,
      coll: 'BINARY',
      key: 1,
    },
  ],
  rich_coll: [
    {
      seqno: 0,
      cid: 1,
      name: 'v',
      desc: 0,
      coll: 'NOCASE',
      key: 1,
    },
  ],
  u_auto: [
    {
      seqno: 0,
      cid: 1,
      name: 'v',
      desc: 0,
      coll: 'BINARY',
      key: 1,
    },
  ],
  u_auto2: [
    {
      seqno: 0,
      cid: 2,
      name: 'b',
      desc: 0,
      coll: 'BINARY',
      key: 1,
    },
  ],
  wr_auto_auto: [
    {
      seqno: 0,
      cid: 0,
      name: 'a',
      desc: 0,
      coll: 'BINARY',
      key: 1,
    },
    {
      seqno: 1,
      cid: 1,
      name: 'b',
      desc: 0,
      coll: 'BINARY',
      key: 1,
    },
  ],
  wr_auto: [
    {
      seqno: 0,
      cid: 0,
      name: 'id',
      desc: 0,
      coll: 'BINARY',
      key: 1,
    },
  ],
}

const defaultIndexInfoRows = [
  {
    seqno: 0,
    cid: 0,
    name: 'id',
    desc: 1,
    coll: 'NOCASE',
    key: 1,
  },
]

/**
 * Builds native index-member rows for the requested index and test variation.
 *
 * @param p - Parameters supplied to the native fixture SQL call.
 * @param options - Fixture controls for outcomes, observed calls, and failure
 *   scenarios.
 *
 * @returns Native index-member rows for the requested index and test variation.
 */
function fixtureIndexInfo(p: readonly unknown[], options: FixtureOptions): unknown[] {
  const name = p[0]

  if (name === options.quotedIndexName) return structuredClone(quotedIndexInfoRows)

  return structuredClone(
    typeof name === 'string'
      ? ((Object.hasOwn(indexInfoRows, name) ? indexInfoRows[name] : undefined) ??
          defaultIndexInfoRows)
      : defaultIndexInfoRows,
  )
}

/**
 * Injects richer native unique-index semantics into the selected fixture query result.
 *
 * @param options - Fixture controls for outcomes, observed calls, and failure
 *   scenarios.
 * @param query - Compiled SQL and ordered parameter bindings for the current physical
 *   call.
 * @param p - Parameters supplied to the native fixture SQL call.
 * @param rows - Ordered native observations or result rows to process.
 *
 * @returns Native rows with richer unique-index semantics injected into the selected
 *   query.
 */
function applyRichUniqueIndexRows(
  options: FixtureOptions,
  query: { sql: string; params: readonly unknown[] },
  p: readonly unknown[],
  rows: unknown[],
) {
  if (options.richUniqueIndex && query.sql.includes('index_list') && p[0] === 'simple')
    rows = [{ seq: 0, name: 'simple_unique', unique: 1, origin: 'u', partial: 0 }]

  if (
    options.richUniqueIndex &&
    query.sql.includes('index_xinfo') &&
    p[0] === 'simple_unique'
  )
    rows = [{ seqno: 0, cid: 1, name: 'value', desc: 1, coll: 'BINARY', key: 1 }]

  return rows
}

/**
 * Selects native SQLite fixture rows for the requested PRAGMA or inventory query.
 *
 * @param query - Compiled SQL and ordered parameter bindings for the current physical
 *   call.
 * @param options - Fixture controls for outcomes, observed calls, and failure
 *   scenarios.
 * @param tables - Observed table definitions used to build fixture catalog evidence.
 * @param schema - Valibot schema used to read validation, storage, and metadata facts.
 * @param xinfo - Native table-column observations indexed by table name.
 * @param p - Parameters supplied to the native fixture SQL call.
 *
 * @returns The configured native observations for the requested SQLite catalog query.
 */
function readSqliteFixtureRows(
  query: { sql: string; params: readonly unknown[] },
  options: FixtureOptions,
  tables: unknown[],
  schema: unknown[],
  xinfo: Record<string, unknown[]>,
  p: readonly unknown[],
): unknown[] {
  return query.sql.includes('sqlite_version')
    ? [{ version: options.version ?? '3.37.0' }]
    : query.sql.includes('database_list')
      ? [{ seq: 0, name: 'main', file: '' }]
      : query.sql.includes('table_list')
        ? tables
        : query.sql.includes('sqlite_schema')
          ? schema
          : query.sql.includes('table_xinfo')
            ? (xinfo[String(p[0])] ?? []).map((row) => ({
                ...(row as Record<string, unknown>),
                column_notnull: (row as Record<string, unknown>).notnull,
              }))
            : query.sql.includes('index_list')
              ? fixtureIndexList(p, options)
              : query.sql.includes('index_xinfo')
                ? fixtureIndexInfo(p, options)
                : query.sql.includes('foreign_key_list')
                  ? p[0] === 'child'
                    ? structuredClone(executeSqliteFixtureData)
                    : []
                  : []
}

// oxlint-disable-next-line complexity
/**
 * Dispatches native SQLite catalog queries and applies configured races or
 * malformed-row variations.
 *
 * @param query - Compiled SQL and ordered parameter bindings for the current physical
 *   call.
 * @param options - Fixture controls for outcomes, observed calls, and failure
 *   scenarios.
 * @param tables - Observed table definitions used to build fixture catalog evidence.
 * @param schema - Valibot schema used to read validation, storage, and metadata facts.
 * @param xinfo - Native table-column observations indexed by table name.
 * @param calls - Recorded SQL, lifecycle, or hook calls used by the test assertions.
 *
 * @returns Native catalog rows with configured races and malformed observations.
 */
async function executeSqliteFixture(
  query: Parameters<CatalogExecutor['execute']>[0],
  options: FixtureOptions,
  tables: unknown[],
  schema: unknown[],
  xinfo: ReturnType<typeof fixtureColumnRows>,
  calls: Map<string, number>,
): Promise<unknown[]> {
  const p = query.params
  let rows: unknown[] = readSqliteFixtureRows(query, options, tables, schema, xinfo, p)

  if (options.simpleForeignKey && query.sql.includes('foreign_key_list'))
    rows =
      p[0] === 'child'
        ? [
            {
              id: 0,
              seq: 0,
              table: 'parent',
              from: 'pa',
              to: 'id',
              on_update: 'CASCADE',
              on_delete: 'SET NULL',
              match: 'NONE',
            },
          ]
        : []

  const key = query.sql + JSON.stringify(query.params)
  const count = (calls.get(key) ?? 0) + 1
  calls.set(key, count)

  rows = applyRichUniqueIndexRows(options, query, p, rows)

  rows = malformedIndexRows(rows, query, options)

  if (options.race && count > 1 && query.sql.includes(options.race))
    rows = [
      ...rows,
      ...(rows[0]
        ? [{ ...(rows[0] as Record<string, unknown>), name: 'race_added' }]
        : []),
    ]

  rows = malformedFixtureRows(rows, query, options)

  if (options.reverse) rows = rows.slice().reverse()

  return rows
}

/**
 * Creates a catalog executor with controlled native rows, ordering, malformed evidence,
 * and race behavior.
 *
 * @param options - Fixture controls for outcomes, observed calls, and failure
 *   scenarios.
 *
 * @returns A catalog executor with controlled native rows, ordering, malformed evidence,
 *   and race behavior.
 */
function fixtureExecutor(options: FixtureOptions = {}): CatalogExecutor {
  const tables = fixtureTableRows(options)

  const schema = fixtureSchemaRows(options)

  const xinfo = fixtureColumnRows(options)

  const calls = new Map<string, number>()
  return {
    // oxlint-disable-next-line complexity
    /** Executes fixture SQL with the configured native observations. */
    execute: (query) =>
      executeSqliteFixture(query, options, tables, schema, xinfo, calls),
  }
}

/**
 * Creates catalog observations whose requested row order can be reversed.
 *
 * @param reverse - Whether fixture rows should reverse their order to test canonical
 *   normalization.
 *
 * @returns Catalog observations whose requested row order can be reversed.
 */
function executeSqliteCatalogFixture(reverse: boolean): CatalogExecutor {
  const fixture = fixtureExecutor({ reverse })

  return {
    /** Executes fixture SQL with the configured native observations. */
    execute: async (query) => {
      if (query.sql.includes('sqlite_schema')) {
        const rows = await fixture.execute(query)
        return rows.map((row) =>
          (row as { name?: string }).name === 'child'
            ? {
                ...(row as Record<string, unknown>),
                sql: 'CREATE TABLE child(id INTEGER PRIMARY KEY, pa INTEGER, pb INTEGER, FOREIGN KEY(pa) REFERENCES parent(id) ON DELETE CASCADE, FOREIGN KEY(pa) REFERENCES parent(v) ON UPDATE RESTRICT ON DELETE SET NULL)',
              }
            : row,
        )
      }

      if (query.sql.includes('foreign_key_list') && query.params[0] === 'child') {
        const rows = structuredClone(executeSqliteCatalogFixtureRows)

        return reverse ? rows.reverse() : rows
      }

      return fixture.execute(query)
    },
  }
}

/**
 * Adds attached and temporary database observations to the ordinary SQLite catalog
 * fixture.
 *
 * @param reverse - Whether fixture rows should reverse their order to test canonical
 *   normalization.
 *
 * @returns A catalog executor adding attached and temporary namespace observations.
 */
function createExternalSqliteExecutor(reverse: boolean): CatalogExecutor {
  const fixture = fixtureExecutor({ reverse })

  return {
    /** Executes fixture SQL with the configured native observations. */
    execute: async (query) => {
      const rows = await fixture.execute(query)

      if (query.sql.includes('database_list')) {
        const databases = [
          { seq: 0, name: 'main', file: '' },
          { seq: 1, name: 'aux', file: 'aux.db' },
          { seq: 2, name: 'temp', file: '' },
        ]

        return reverse ? databases.reverse() : databases
      }

      if (query.sql.includes('table_list')) {
        const relations = [
          ...rows,
          {
            schema: 'aux',
            name: 'attached_item',
            type: 'table',
            ncol: 1,
            wr: 0,
            strict: 0,
          },
          {
            schema: 'temp',
            name: 'temporary_item',
            type: 'table',
            ncol: 1,
            wr: 0,
            strict: 0,
          },
        ]

        return reverse ? relations.reverse() : relations
      }

      return rows
    },
  }
}

export {
  createExternalSqliteExecutor,
  emptyFixture,
  executeSqliteCatalogFixture,
  fixtureExecutor,
  request,
  sqliteCatalog,
}
