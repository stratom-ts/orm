import { SqliteTableMetadataError } from './tableMetadataError'

/** Returns the offset after a line or block comment, if one starts here. */
function scanSqliteComment(sql: string, index: number): number | undefined {
  if (sql.startsWith('--', index)) {
    const end = sql.indexOf('\n', index + 2)
    return end < 0 ? sql.length : end + 1
  }

  if (!sql.startsWith('/*', index)) return undefined

  const end = sql.indexOf('*/', index + 2)

  if (end < 0)
    throw new SqliteTableMetadataError(
      'Malformed SQLite schema SQL: unterminated block comment',
    )

  return end + 2
}

/** Skips a string or quoted identifier, honoring doubled quotes except in brackets. */
function scanSqliteQuotedToken(
  sql: string,
  index: number,
): { close: string; end: number } | undefined {
  const open = sql[index]

  if (open !== "'" && open !== '"' && open !== '`' && open !== '[') return undefined

  const close = open === '[' ? ']' : open
  let cursor = index + 1

  while (cursor < sql.length) {
    if (sql[cursor] !== close) {
      cursor++
      continue
    }

    if (close !== ']' && sql[cursor + 1] === close) {
      cursor += 2
      continue
    }

    return { close, end: cursor + 1 }
  }

  const description = open === "'" ? 'string' : 'quoted identifier'

  throw new SqliteTableMetadataError(
    `Malformed SQLite schema SQL: unterminated ${description}`,
  )
}

/** Collects unquoted ASCII words for clause checks without parsing a definition. */
function tokenizeSqliteSql(sql: string): string[] {
  let index = 0
  const tokens: string[] = []

  while (index < sql.length) {
    const start = index
    while (index < sql.length && /[A-Za-z0-9_]/.test(sql[index])) index++

    if (index > start) tokens.push(sql.slice(start, index).toUpperCase())
    if (index === sql.length) break

    index =
      scanSqliteComment(sql, index) ?? scanSqliteQuotedToken(sql, index)?.end ?? index + 1
  }

  return tokens
}

/** Scan the entire string so malformed SQL after a matching keyword still fails. */
function hasSqliteToken(sql: string, wanted: string): boolean {
  return tokenizeSqliteSql(sql).includes(wanted)
}

export { hasSqliteToken, scanSqliteComment, scanSqliteQuotedToken, tokenizeSqliteSql }
