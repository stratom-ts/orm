import type { DialectMigrationAdapter } from '@/ddl/migrationProgram'

import { compileColumnQuery } from './columnQuery'
import type { Dialect } from './types'

type DialectDefinition = Omit<Dialect, 'migration'> &
  Pick<DialectMigrationAdapter, 'lower' | 'execute' | 'history'>

/** Binds one dialect's facets to its derived Migration adapter. */
export function defineDialect({
  id,
  classifyDriverError,
  identity,
  naming,
  schema,
  query,
  catalog,
  operations,
  lower,
  history,
  execute,
}: DialectDefinition): Dialect {
  return {
    id,
    classifyDriverError,
    identity,
    naming,
    schema,
    query: {
      rawSql: query.rawSql,
      expressionResult: query.expressionResult?.bind(query),
      expressionComparable: query.expressionComparable?.bind(query),
      numericAssignmentType: query.numericAssignmentType?.bind(query),
      validateValueMapping: query.validateValueMapping?.bind(query),
      mapParamValue: query.mapParamValue?.bind(query),
      mapResultValue: query.mapResultValue?.bind(query),
      resolve(handles, options) {
        const resolved = query.resolve(handles, options)
        return {
          compile: (node) => compileColumnQuery(resolved, node, options?.columnNames),
          findRelationMatches: resolved.findRelationMatches.bind(resolved),
          findColumnMatches: resolved.findColumnMatches.bind(resolved),
        }
      },
    },
    catalog,
    operations,
    migration: {
      ...(history ? { history } : {}),
      planning: { identity, naming, schema },
      catalog,
      lower,
      execute,
    },
  }
}
