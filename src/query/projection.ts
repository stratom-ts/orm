import { baseTable, isTableHandle } from '@/defineTable'
import type {
  DialectQueryResolution,
  SelectAst,
  SelectItemAst,
  SqlExprAst,
} from '@/dialects'
import type { RelationIdentityInput } from '@/schemas'
import { cteAliases } from '@/types/cte'
import type { ReadSource } from '@/types/tableHandle'
import { QueryError } from '@/utils/error'

import type { ValueMapper } from './mapping'
import type { ResultValue } from './result'
import { queryRelationSource } from './sourceRelation'
import { nestedDefinitions, selectDefinitions } from './subquery'

const cteOutputNames = new WeakMap<object, readonly OutputName[]>()
const cteOutputSources = new WeakMap<
  object,
  ReadonlyMap<string, ResultValue | undefined>
>()

function mappingSource(handle: ReadSource, column: string): ResultValue | undefined {
  const alias = cteAliases.get(handle)

  if (alias) return mappingSource(alias, column)

  return cteOutputSources.get(handle)?.get(column)
}

type ProjectionUse = 'rows' | 'single' | 'discarded'

type OutputName = { sqlName: string; outputName: string }

const projections = new WeakMap<SelectAst, SelectProjection>()

/**
 * Chooses bounded SQL names without colliding with authored output names.
 *
 * @example
 *   outputAliases(['', '__stratom_c0']) // SQL names: __stratom_c1, __stratom_c0
 *
 * @param names - Application output names in selection order.
 * @param discard - Allow duplicate names when the caller ignores projected values.
 *
 * @returns SQL and application name pairs in selection order.
 */
function outputAliases(names: readonly string[], discard = false): OutputName[] {
  const reserved = new Set(names)

  if (!discard && reserved.size !== names.length) {
    const duplicate = names.find((name, index) => names.indexOf(name) !== index)
    throw new QueryError({
      message: `Query output columns are ambiguous; select output column "${duplicate}" is ambiguous; alias one of the selected columns`,
    })
  }

  const folded = names.map((name) => name.replace(/[A-Z]/g, (char) => char.toLowerCase()))
  const reservedSqlNames = new Set(folded)
  const emitted = new Set<string>()
  let sequence = 0
  return names.map((outputName, index) => {
    let sqlName = outputName
    const encoded = new TextEncoder().encode(outputName)

    if (
      emitted.has(folded[index]) ||
      outputName.length === 0 ||
      encoded.length > 63 ||
      outputName.includes('\0') ||
      new TextDecoder().decode(encoded) !== outputName
    ) {
      do {
        sqlName = `__stratom_c${sequence++}`
      } while (reservedSqlNames.has(sqlName))

      reservedSqlNames.add(sqlName)
    }

    emitted.add(sqlName === outputName ? folded[index] : sqlName)
    return { sqlName, outputName }
  })
}

/**
 * Finds a selected relation source before physical column lowering.
 *
 * @example
 *   sourceHandle(query, node.relation)
 *
 * @param query - Resolved relation lookup and dialect compilation operations.
 * @param relation - Prepared relation occurrence or authored relation to resolve.
 *
 * @returns The registered source, or undefined for an unregistered relation.
 */
function sourceHandle(
  query: DialectQueryResolution,
  relation: RelationIdentityInput,
): ReadSource | undefined {
  const source = queryRelationSource(relation)

  if (source) return source
  if ('cte' in relation && relation.cte === true) return undefined

  const matches = query.findRelationMatches(relation)

  if (matches.length > 1) throw new QueryError({ message: 'Query relation is ambiguous' })

  return matches[0]
}

/**
 * Expands registered wildcard sources while preserving unknown dialect relations.
 *
 * @example
 *   expandSelection({ ...node, selection: [{ kind: 'all' }] }, query)
 *
 * @param node - Select AST with application column names.
 * @param query - Resolved relation lookup and dialect compilation operations.
 *
 * @returns Selection items with known wildcards replaced by application columns.
 */
function expandSelection(
  node: SelectAst,
  query: DialectQueryResolution,
): SelectItemAst[] {
  const relations = [node.relation, ...(node.joins ?? []).map((join) => join.relation)]
  return (node.selection.length ? node.selection : [{ kind: 'all' as const }]).flatMap(
    (item): SelectItemAst[] => {
      if (item.kind !== 'all') return [item]

      const selected = item.relation ? [item.relation] : relations
      const handles = selected.map((relation) => sourceHandle(query, relation))

      if (!handles.every((handle) => handle !== undefined)) return [item]

      return handles.flatMap((handle, index) =>
        Object.keys(handle.getSchema().entries).map((column) => ({
          kind: 'column' as const,
          relation: selected[index],
          column,
          alias: column,
        })),
      )
    },
  )
}

/** One projection owns expansion, source provenance, SQL names and result conversion. */
class SelectProjection {
  readonly node: SelectAst
  readonly outputs: OutputName[]
  readonly resultNames: OutputName[]
  readonly source: ResultValue | undefined
  readonly sources: readonly (ResultValue | undefined)[]
  private readonly columns = new Map<string, ResultValue>()

  /**
   * Prepares output names and source mappings together for one select.
   *
   * @example
   *   const projection = new SelectProjection(node, query, 'single')
   *
   * @param node - Select AST with application column names.
   * @param query - Resolved relation lookup and dialect compilation operations.
   * @param use - Rows require unique names, single requires one output, and discarded
   *   permits duplicates.
   */
  constructor(node: SelectAst, query: DialectQueryResolution, use: ProjectionUse) {
    const selection = expandSelection(node, query)

    if (use === 'single' && selection.length !== 1)
      throw new QueryError({
        message: 'Scalar and IN subqueries require exactly one projected value',
      })

    this.node = { ...node, selection }
    this.outputs = outputAliases(
      selection.map((item) =>
        item.kind === 'all'
          ? '*'
          : (item.alias ?? (item.kind === 'column' ? item.column : '')),
      ),
      use === 'discarded',
    )
    this.resultNames = this.outputs.filter(
      ({ sqlName, outputName }) => sqlName !== outputName,
    )
    const sources = selection.map((item) => {
      if (item.kind === 'all') return undefined

      const source = SelectProjection.value(
        item.kind === 'column' ? item : item.expr,
        query,
        node.relation,
      )

      return source && item.kind === 'expr' && item.expr.kind === 'scalar'
        ? { ...source, bypassNull: true }
        : source
    })

    this.sources = sources
    this.source = sources[0]

    for (const [index, source] of sources.entries()) {
      if (!source) continue

      this.columns.set(this.outputs[index].outputName, source)
    }
  }

  validate(mapper: ValueMapper): void {
    for (const value of this.sources) if (value) mapper.resultContract(value)
  }

  /**
   * Maps each selected source once and preserves NULL from absent scalar results.
   *
   * @example
   *   projection.mapRows(mapper, [{ latest: null }]) // Keeps the scalar NULL.
   *
   * @param mapper - Client value mapper for the original source columns.
   * @param rows - Executed rows whose SQL output names have already been restored.
   *
   * @returns Mapped rows, with scalar NULLs and non-object values preserved.
   */
  mapRows(mapper: ValueMapper, rows: unknown[]): unknown[] {
    const contracts = new Map(
      [...this.columns].map(([name, value]) => [name, mapper.resultContract(value)]),
    )

    return rows.map((row) => {
      if (row === null || typeof row !== 'object' || Array.isArray(row)) return row

      return Object.fromEntries(
        Object.entries(row).map(([key, value]) => {
          const source = this.columns.get(key)
          const contract = contracts.get(key)
          return [
            key,
            source &&
            contract &&
            !((source.bypassNull || this.node.compound) && value === null)
              ? contract.mapResult(value)
              : value,
          ]
        }),
      )
    })
  }

  /**
   * Reuses projection decisions for prepared copies without caching caller-authored ASTs.
   *
   * @example
   *   const projection = prepareSelectProjection(node, query, 'rows')
   *
   * @param node - Select AST with application column names.
   * @param query - Resolved relation lookup and dialect compilation operations.
   * @param use - Rows require unique names, single requires one output, and discarded
   *   permits duplicates.
   *
   * @returns Projection decisions shared by scope preparation, lowering, and execution.
   */
  static readonly prepare = (
    node: SelectAst,
    query: DialectQueryResolution,
    use: ProjectionUse = 'rows',
  ): SelectProjection => {
    let projection = projections.get(node)

    if (!projection) {
      projection = new SelectProjection(node, query, use)
      projections.set(projection.node, projection)
    }

    return projection
  }

  /**
   * Follows output provenance through columns, built-in expressions, and nested scalars.
   *
   * @example
   *   projectionValue({ kind: 'scalar', query: inner }, query)
   *
   * @param expr - Resolved expression whose value may need source-column mapping.
   * @param query - Resolved relation lookup and dialect compilation operations.
   * @param relation - Fallback relation for an unqualified column expression.
   *
   * @returns Private output metadata, or undefined when no result contract is known.
   */
  static readonly value = (
    expr: SqlExprAst,
    query: DialectQueryResolution,
    relation?: RelationIdentityInput,
  ): ResultValue | undefined => {
    if (expr.kind === 'scalar') {
      const builder = nestedDefinitions.get(expr.query)
      const authored = builder && selectDefinitions.get(builder)
      return SelectProjection.prepare(authored ? authored.build() : expr.query, query)
        .source
    }

    if (expr.kind === 'outer') return SelectProjection.value(expr.ref, query, relation)

    if (expr.kind !== 'column') {
      return {
        kind: expr.kind,
        ...('arg' in expr
          ? { operand: SelectProjection.value(expr.arg, query, relation) }
          : {}),
        bypassNull: true,
      }
    }

    const selected = expr.relation ?? relation
    const handle = selected && sourceHandle(query, selected)

    if (!handle) return undefined
    if (!isTableHandle(handle)) return mappingSource(handle, expr.column)

    return { kind: 'column', handle: baseTable(handle), column: expr.column }
  }
}

const prepareSelectProjection = SelectProjection.prepare
const projectionValue = SelectProjection.value

export type { ProjectionUse }

export {
  outputAliases,
  prepareSelectProjection,
  projectionValue,
  cteOutputNames,
  cteOutputSources,
}
