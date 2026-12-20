import { asciiFoldSqliteIdentifier } from './identity'
import { normalizeSqliteDefaultExpression } from './normalize'
import { scanSqliteComment, scanSqliteQuotedToken } from './sqlScan'
import { SqliteTableMetadataError } from './tableMetadataError'

type DefinitionToken = {
  kind: 'word' | 'identifier' | 'string' | 'symbol'
  value: string
  raw: string
}

type NativeIndexTerm = { name: string; coll: string; desc: boolean }

type NativeIndexDefinition = {
  partial: boolean
  hasSimpleTerms(columnCollations: ReadonlyMap<string, string>): boolean
}

type NativeColumnEvidence = {
  name: string
  type: string
  collation: string
  notNull: boolean
  default: string | null
  hidden: 0 | 2 | 3
}

type NativeConstraintEvidence = {
  primaryKey: { columns: string[]; terms: NativeIndexTerm[]; rowidAlias: boolean } | null
  keys: { origin: 'pk' | 'u'; terms: NativeIndexTerm[] }[]
  foreignKeys: {
    columns: string[]
    table: string
    referencedColumns: string[] | null
    onDelete: string
    onUpdate: string
  }[]
}

type NativeDefinitionEvidence = NativeConstraintEvidence & {
  kind: 'table' | 'virtual'
  strict: boolean
  withoutRowid: boolean
  columns: NativeColumnEvidence[]
}

function definitionWordEnd(sql: string, index: number): number {
  let end = index + 1
  while (end < sql.length && /[A-Za-z0-9_$\u0080-\uFFFF]/.test(sql[end])) end++
  return end
}

/** Keeps clause boundaries and quoted identifiers when checking native constraints. */
function definitionTokens(sql: string): DefinitionToken[] {
  const tokens: DefinitionToken[] = []
  let index = 0

  while (index < sql.length) {
    const char = sql[index]

    const commentEnd = scanSqliteComment(sql, index)
    const quoted = scanSqliteQuotedToken(sql, index)

    if (/\s/.test(char)) {
      index++
    } else if (commentEnd !== undefined) {
      index = commentEnd
    } else if (quoted !== undefined) {
      const { close, end } = quoted

      const raw = sql.slice(index + 1, end - 1)
      tokens.push({
        kind: char === "'" ? 'string' : 'identifier',
        value: close === ']' ? raw : raw.replaceAll(close + close, close),
        raw: sql.slice(index, end),
      })

      index = end
    } else if (/[A-Za-z0-9_$\u0080-\uFFFF]/.test(char)) {
      const end = definitionWordEnd(sql, index)
      tokens.push({
        kind: 'word',
        value: sql.slice(index, end),
        raw: sql.slice(index, end),
      })

      index = end
    } else {
      tokens.push({ kind: 'symbol', value: char, raw: char })
      index++
    }
  }

  return tokens
}

function definitionWord(token: DefinitionToken | undefined, word: string): boolean {
  return (
    token?.kind === 'word' &&
    asciiFoldSqliteIdentifier(token.value) === word.toLowerCase()
  )
}

function definitionIdentifier(token: DefinitionToken | undefined): string {
  if (token?.kind === 'word' || token?.kind === 'identifier' || token?.kind === 'string')
    return token.value

  throw new SqliteTableMetadataError(
    'SQLite native constraint has an unparseable identifier',
  )
}

/** Splits a parenthesized native clause at commas outside nested expressions. */
function definitionSegments(
  tokens: readonly DefinitionToken[],
  open: number,
): {
  segments: DefinitionToken[][]
  end: number
} {
  if (tokens[open]?.kind !== 'symbol' || tokens[open].value !== '(')
    throw new SqliteTableMetadataError('SQLite native constraint has no column list')

  const segments: DefinitionToken[][] = [[]]
  let depth = 1
  for (let index = open + 1; index < tokens.length; index++) {
    const token = tokens[index]

    if (token.kind === 'symbol' && token.value === '(') depth++
    if (token.kind === 'symbol' && token.value === ')') depth--
    if (depth === 0) return { segments, end: index }

    if (token.kind === 'symbol' && token.value === ',' && depth === 1) segments.push([])
    else segments.at(-1)!.push(token)
  }

  throw new SqliteTableMetadataError(
    'Malformed SQLite schema SQL: unterminated column list',
  )
}

function definitionColumns(tokens: readonly DefinitionToken[], open: number): string[] {
  return definitionSegments(tokens, open).segments.map((segment) =>
    definitionIdentifier(segment[0]),
  )
}

function definitionIndexTerms(
  tokens: readonly DefinitionToken[],
  open: number,
  columnCollations: ReadonlyMap<string, string>,
): NativeIndexTerm[] {
  return definitionSegments(tokens, open).segments.map((segment) => {
    const name = definitionIdentifier(segment[0])
    let coll = columnCollations.get(asciiFoldSqliteIdentifier(name)) ?? 'BINARY'
    let desc = false
    for (let index = 1; index < segment.length; index++) {
      if (definitionWord(segment[index], 'COLLATE'))
        coll = definitionIdentifier(segment[index + 1])

      if (definitionWord(segment[index], 'DESC')) desc = true
    }

    return { name, coll, desc }
  })
}

function nativeForeignKey(
  segment: readonly DefinitionToken[],
  columns: string[],
  reference: number,
): NativeConstraintEvidence['foreignKeys'][number] {
  const table = definitionIdentifier(segment[reference + 1])
  const target = segment.at(reference + 2)
  const referencedColumns =
    target?.kind === 'symbol' && target.value === '('
      ? definitionColumns(segment, reference + 2)
      : null

  const actions = { onDelete: 'NO ACTION', onUpdate: 'NO ACTION' }
  const actionStart =
    referencedColumns === null
      ? reference + 2
      : definitionSegments(segment, reference + 2).end + 1

  for (let index = actionStart; index < segment.length; index++) {
    if (definitionWord(segment[index], 'REFERENCES')) break
    if (!definitionWord(segment[index], 'ON')) continue

    const kind = definitionWord(segment[index + 1], 'DELETE')
      ? 'onDelete'
      : definitionWord(segment[index + 1], 'UPDATE')
        ? 'onUpdate'
        : null

    if (kind === null) continue

    const first = definitionIdentifier(segment[index + 2]).replace(/[a-z]/g, (letter) =>
      letter.toUpperCase(),
    )

    const second =
      first === 'SET' || first === 'NO'
        ? ` ${definitionIdentifier(segment[index + 3]).replace(/[a-z]/g, (letter) => letter.toUpperCase())}`
        : ''

    actions[kind] = first + second
  }

  return { columns, table, referencedColumns, ...actions }
}

function definitionSegmentHead(segment: readonly DefinitionToken[]) {
  const start = definitionWord(segment[0], 'CONSTRAINT') ? 2 : 0
  const tableClause =
    definitionWord(segment[start], 'PRIMARY') ||
    definitionWord(segment[start], 'UNIQUE') ||
    definitionWord(segment[start], 'FOREIGN') ||
    definitionWord(segment[start], 'CHECK') ||
    definitionWord(segment[0], 'CONSTRAINT')

  return {
    start: tableClause ? start : 1,
    column: tableClause ? null : definitionIdentifier(segment[0]),
  }
}

/** Reconstructs token SQL without comments or insignificant whitespace. */
function definitionSql(tokens: readonly DefinitionToken[]): string {
  let sql = ''
  let previous: DefinitionToken | undefined

  for (const token of tokens) {
    const separated =
      previous !== undefined &&
      previous.kind !== 'symbol' &&
      token.kind !== 'symbol' &&
      !(definitionWord(previous, 'X') && token.kind === 'string')

    sql += (separated ? ' ' : '') + token.raw
    previous = token
  }

  return sql
}

/** Finds a top-level token matching a column-constraint predicate. */
function definitionTopLevelIndex(
  segment: readonly DefinitionToken[],
  start: number,
  predicate: (index: number) => boolean,
): number {
  let depth = 0

  for (let index = start; index < segment.length; index++) {
    const token = segment[index]

    if (token.kind === 'symbol' && token.value === '(') depth++
    if (token.kind === 'symbol' && token.value === ')') depth--
    if (depth === 0 && predicate(index)) return index
  }

  return -1
}

/** Distinguishes a generated-column clause from GENERATED used in a type name. */
function definitionGeneratedStart(
  segment: readonly DefinitionToken[],
  index: number,
): boolean {
  if (!definitionWord(segment[index], 'GENERATED')) return false

  const asIndex = definitionWord(segment[index + 1], 'ALWAYS') ? index + 2 : index + 1

  return definitionWord(segment[asIndex], 'AS') && segment[asIndex + 1]?.value === '('
}

/** Recognizes a real column constraint without consuming type-name keywords. */
function definitionColumnConstraintAt(
  segment: readonly DefinitionToken[],
  index: number,
): boolean {
  const token = segment[index]

  return (
    definitionWord(token, 'CONSTRAINT') ||
    definitionWord(token, 'PRIMARY') ||
    definitionWord(token, 'NOT') ||
    definitionWord(token, 'NULL') ||
    definitionWord(token, 'UNIQUE') ||
    definitionWord(token, 'CHECK') ||
    definitionWord(token, 'DEFAULT') ||
    definitionWord(token, 'COLLATE') ||
    definitionWord(token, 'REFERENCES') ||
    definitionGeneratedStart(segment, index) ||
    (definitionWord(token, 'AS') && segment[index + 1]?.value === '(')
  )
}

/** Extracts a DEFAULT clause up to the next top-level column constraint. */
function definitionColumnDefault(
  segment: readonly DefinitionToken[],
  constraintStart: number,
): string | null {
  const defaultIndex = definitionTopLevelIndex(segment, constraintStart, (index) =>
    definitionWord(segment[index], 'DEFAULT'),
  )

  if (defaultIndex < 0) return null

  const defaultEnd = definitionTopLevelIndex(segment, defaultIndex + 1, (index) => {
    if (index === defaultIndex + 1) return false

    return definitionColumnConstraintAt(segment, index)
  })

  return definitionSql(
    segment.slice(defaultIndex + 1, defaultEnd < 0 ? segment.length : defaultEnd),
  )
}

/** Finds a column's own collation outside defaults and other expressions. */
function definitionColumnCollation(segment: readonly DefinitionToken[]): string | null {
  let depth = 0
  for (let index = 1; index < segment.length; index++) {
    const token = segment[index]

    if (token.kind === 'symbol' && token.value === '(') depth++
    if (token.kind === 'symbol' && token.value === ')') depth--

    if (depth === 0 && definitionWord(token, 'COLLATE'))
      return definitionIdentifier(segment[index + 1])
  }

  return null
}

/** Extracts one ordinary-table column's independently retained native facts. */
function definitionColumnEvidence(
  segment: readonly DefinitionToken[],
): NativeColumnEvidence | null {
  const { column } = definitionSegmentHead(segment)

  if (column === null) return null

  const firstConstraint = definitionTopLevelIndex(segment, 1, (index) =>
    definitionColumnConstraintAt(segment, index),
  )

  const constraintStart = firstConstraint < 0 ? segment.length : firstConstraint
  const type = definitionSql(segment.slice(1, constraintStart))
  const notNull =
    definitionTopLevelIndex(
      segment,
      constraintStart,
      (index) =>
        definitionWord(segment[index], 'NOT') &&
        definitionWord(segment[index + 1], 'NULL'),
    ) >= 0

  const defaultSql = definitionColumnDefault(segment, constraintStart)
  const generatedIndex = definitionTopLevelIndex(
    segment,
    constraintStart,
    (index) => definitionWord(segment[index], 'AS') && segment[index + 1]?.value === '(',
  )

  let hidden: NativeColumnEvidence['hidden'] = 0

  if (generatedIndex >= 0) {
    const expressionEnd = definitionSegments(segment, generatedIndex + 1).end
    hidden = definitionWord(segment[expressionEnd + 1], 'STORED') ? 3 : 2
  }

  return {
    name: column,
    type,
    collation: definitionColumnCollation(segment) ?? 'BINARY',
    notNull,
    default: defaultSql,
    hidden,
  }
}

function definitionPrimaryKey(
  segment: readonly DefinitionToken[],
  index: number,
  column: string | null,
  collations: ReadonlyMap<string, string>,
): NonNullable<NativeConstraintEvidence['primaryKey']> {
  const terms =
    column === null
      ? definitionIndexTerms(segment, index + 2, collations)
      : [
          {
            name: column,
            coll: collations.get(asciiFoldSqliteIdentifier(column)) ?? 'BINARY',
            desc: definitionWord(segment[index + 2], 'DESC'),
          },
        ]

  const columns = terms.map((term) => term.name)
  return {
    columns,
    terms,
    rowidAlias:
      column === null
        ? columns.length === 1
        : !definitionWord(segment[index + 2], 'DESC'),
  }
}

function definitionUnique(
  segment: readonly DefinitionToken[],
  index: number,
  column: string | null,
  collations: ReadonlyMap<string, string>,
): NativeIndexTerm[] {
  if (column === null) return definitionIndexTerms(segment, index + 1, collations)

  return [
    {
      name: column,
      coll: collations.get(asciiFoldSqliteIdentifier(column)) ?? 'BINARY',
      desc: false,
    },
  ]
}

function definitionForeignKey(
  segment: readonly DefinitionToken[],
  index: number,
): { key: NativeConstraintEvidence['foreignKeys'][number]; end: number } {
  const source = definitionColumns(segment, index + 2)
  const end = definitionSegments(segment, index + 2).end

  if (!definitionWord(segment[end + 1], 'REFERENCES'))
    throw new SqliteTableMetadataError(
      'SQLite native foreign key has no REFERENCES clause',
    )

  return { key: nativeForeignKey(segment, source, end + 1), end }
}

function decodeDefinitionSegment(
  segment: readonly DefinitionToken[],
  collations: ReadonlyMap<string, string>,
): NativeConstraintEvidence {
  const result: NativeConstraintEvidence = {
    primaryKey: null,
    keys: [],
    foreignKeys: [],
  }

  const { start, column } = definitionSegmentHead(segment)
  let depth = 0

  for (let index = start; index < segment.length; index++) {
    const token = segment[index]

    if (token.kind === 'symbol' && token.value === '(') depth++
    if (token.kind === 'symbol' && token.value === ')') depth--
    if (depth !== 0 || token.kind !== 'word') continue

    if (definitionWord(token, 'PRIMARY') && definitionWord(segment[index + 1], 'KEY')) {
      result.primaryKey = definitionPrimaryKey(segment, index, column, collations)
      result.keys.push({ origin: 'pk', terms: result.primaryKey.terms })
      index++
      continue
    }

    if (definitionWord(token, 'UNIQUE')) {
      const terms = definitionUnique(segment, index, column, collations)
      result.keys.push({ origin: 'u', terms })
      continue
    }

    if (definitionWord(token, 'FOREIGN') && definitionWord(segment[index + 1], 'KEY')) {
      const foreign = definitionForeignKey(segment, index)
      result.foreignKeys.push(foreign.key)
      index = foreign.end + 2
      continue
    }

    if (definitionWord(token, 'REFERENCES') && column !== null)
      result.foreignKeys.push(nativeForeignKey(segment, [column], index))
  }

  return result
}

/** Reads STRICT and WITHOUT ROWID from the suffix after the table body. */
function definitionTableOptions(tokens: readonly DefinitionToken[], bodyEnd: number) {
  const suffix = tokens.slice(bodyEnd + 1)

  return {
    strict: suffix.some((token) => definitionWord(token, 'STRICT')),
    withoutRowid: suffix.some(
      (token, index) =>
        definitionWord(token, 'WITHOUT') && definitionWord(suffix[index + 1], 'ROWID'),
    ),
  }
}

/** Reads actual CREATE TABLE facts, excluding defaults and comments as syntax. */
function parseSqliteTableDefinition(sql: string): NativeDefinitionEvidence {
  const tokens = definitionTokens(sql)
  const tableKeyword = tokens.findIndex((token) => definitionWord(token, 'TABLE'))

  if (tableKeyword < 0)
    throw new SqliteTableMetadataError('SQLite native definition has no TABLE clause')

  const kind = tokens
    .slice(0, tableKeyword)
    .some((token) => definitionWord(token, 'VIRTUAL'))
    ? 'virtual'
    : 'table'

  if (kind === 'virtual')
    return {
      kind,
      strict: false,
      withoutRowid: false,
      columns: [],
      primaryKey: null,
      keys: [],
      foreignKeys: [],
    }

  const body = tokens.findIndex((token) => token.kind === 'symbol' && token.value === '(')

  if (body < 0)
    throw new SqliteTableMetadataError('SQLite table definition has no column list')

  const definition = definitionSegments(tokens, body)

  const columns = definition.segments
    .map((segment) => definitionColumnEvidence(segment))
    .filter((column): column is NativeColumnEvidence => column !== null)

  const collations = new Map(
    columns.map((column) => [asciiFoldSqliteIdentifier(column.name), column.collation]),
  )

  const result: NativeDefinitionEvidence = {
    kind,
    ...definitionTableOptions(tokens, definition.end),
    columns,
    primaryKey: null,
    keys: [],
    foreignKeys: [],
  }

  for (const segment of definition.segments) {
    const part = decodeDefinitionSegment(segment, collations)

    if (part.primaryKey && result.primaryKey)
      throw new SqliteTableMetadataError(
        'SQLite native definition has multiple primary keys',
      )

    result.primaryKey ??= part.primaryKey
    result.keys.push(...part.keys)
    result.foreignKeys.push(...part.foreignKeys)
  }

  return result
}

/** Recognizes one ascending column term whose effective native collation is BINARY. */
function definitionIndexTermIsSimple(
  term: readonly DefinitionToken[],
  columnCollations: ReadonlyMap<string, string>,
): boolean {
  if (term.length === 0) return false

  const head = term[0]

  if (head.kind !== 'identifier' && head.kind !== 'word' && head.kind !== 'string')
    return false

  if (
    head.kind === 'word' &&
    !/^[A-Za-z_$\u0080-\uFFFF][A-Za-z0-9_$\u0080-\uFFFF]*$/.test(head.value)
  )
    return false

  const nativeCollation = columnCollations.get(asciiFoldSqliteIdentifier(head.value))

  if (nativeCollation === undefined) return false

  let collation = nativeCollation

  for (let index = 1; index < term.length; index++) {
    if (definitionWord(term[index], 'ASC')) continue

    if (definitionWord(term[index], 'COLLATE')) {
      collation = definitionIdentifier(term[index + 1])
      index++
      continue
    }

    return false
  }

  return asciiFoldSqliteIdentifier(collation) === 'binary'
}

/** Reads CREATE INDEX clauses, leaving term checks until partiality is verified. */
function parseSqliteIndexDefinition(sql: string, name: string): NativeIndexDefinition {
  const tokens = definitionTokens(sql)
  const on = tokens.findIndex((token) => definitionWord(token, 'ON'))
  const open = tokens.findIndex(
    (token, position) => position > on && token.kind === 'symbol' && token.value === '(',
  )

  if (on < 0 || open < 0)
    throw new SqliteTableMetadataError(
      `SQLite user index ${JSON.stringify(name)} has malformed native definition`,
    )

  const { segments, end } = definitionSegments(tokens, open)
  const partial = tokens.slice(end + 1).some((token) => definitionWord(token, 'WHERE'))

  return {
    partial,
    hasSimpleTerms(columnCollations: ReadonlyMap<string, string>): boolean {
      return segments.every((term) => definitionIndexTermIsSimple(term, columnCollations))
    },
  }
}

/** Ignores insignificant whitespace and comments in equivalent SQLite defaults. */
function getSqliteDefaultSignature(sql: string): string {
  return definitionTokens(normalizeSqliteDefaultExpression(sql))
    .map((token) =>
      token.kind === 'word' || token.kind === 'identifier'
        ? `${token.kind}:${asciiFoldSqliteIdentifier(token.value)}`
        : `${token.kind}:${token.value}`,
    )
    .join('\0')
}

export type { NativeConstraintEvidence, NativeDefinitionEvidence, NativeIndexTerm }
export {
  getSqliteDefaultSignature,
  parseSqliteIndexDefinition,
  parseSqliteTableDefinition,
}
