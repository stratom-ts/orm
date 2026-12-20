import { isTableHandle, occurrenceAlias } from '@/defineTable'
import type {
  DialectQueryResolution,
  JoinAst,
  OrderByAst,
  PredicateAst,
  QualifiedColumnAst,
  SelectAst,
  SelectCteAst,
  SelectItemAst,
  SqlExprAst,
} from '@/dialects'
import type { RelationIdentityInput } from '@/schemas'
import type { ReadSource, TableHandle } from '@/types'
import { InvariantError, QueryError } from '@/utils'

import {
  authoredSelect,
  cteAttachments,
  cteBase,
  cteDefinitions,
  recursiveSelfHandles,
} from './cte'
import type { Executor } from './executor'
import type { ValueMapper } from './mapping'
import type { ProjectionUse } from './projection'
import { prepareSelectProjection, projectionValue } from './projection'
import { findColumn, findHandle } from './relations'
import { recordQueryRelation } from './sourceRelation'
import { nestedDefinitions, selectDefinitions } from './subquery'

type SelectState = {
  selection: SelectItemAst[]
  joins: JoinAst[]
  joinedHandles: ReadSource[]
  where?: PredicateAst
  hasCursor?: boolean
  orderBy: OrderByAst[]
  limit?: number
  offset?: number
  groupBy: QualifiedColumnAst[]
  having?: PredicateAst
}

type SelectContext = {
  query: DialectQueryResolution
  executor: Executor
  mapper?: ValueMapper
}

type SetOperator = NonNullable<SelectAst['compound']>['operator']
type CompoundClauses = Pick<SelectAst, 'orderBy' | 'limit' | 'offset'>

type AuthoredSelect = Pick<SelectContext, 'query' | 'mapper'> & {
  handles: readonly ReadSource[]
}

type AuthoredCompound = Pick<SelectContext, 'query' | 'mapper'> & {
  operator: SetOperator
  left: SelectAst
  right: SelectAst
}

// Keep source provenance off the AST, including on a compound used as a CTE or subquery.
const authoredSelects = new WeakMap<SelectAst, AuthoredSelect | AuthoredCompound>()

function registerSelect(builder: object, owner: object, build: () => SelectAst): void {
  selectDefinitions.set(builder, { owner, build })
}

/** Reject a foreign operand before building either branch. */
function setOperands(
  build: () => SelectAst,
  other: object,
  owner: object,
): [SelectAst, SelectAst] {
  const definition = selectDefinitions.get(other)

  if (!definition)
    throw new QueryError({ message: 'Set operand requires a select builder' })

  if (definition.owner !== owner)
    throw new QueryError({ message: 'Set operands must share the same client scope' })

  return [build(), definition.build()]
}

function buildCompoundQuery(
  context: SelectContext,
  operator: SetOperator,
  left: SelectAst,
  right: SelectAst,
  clauses: CompoundClauses,
): SelectAst {
  const node: SelectAst = {
    kind: 'select',
    relation: left.relation,
    selection: left.selection,
    // Preserve the output scope when a consumer expands authored wildcards.
    ...(left.joins?.length ? { joins: left.joins } : {}),
    ...clauses,
  }

  authoredSelects.set(node, {
    query: context.query,
    mapper: context.mapper,
    operator,
    left,
    right,
  })

  return node
}

/**
 * Builds the authored select AST and registers its client mapping context.
 *
 * @example
 *   const ast = buildSelectQuery(options)
 *
 * @param options - Table, resolved query operations, mapper, and immutable select state.
 *
 * @returns An authored AST whose projection has not yet been prepared.
 */
function buildSelectQuery(options: {
  handle: ReadSource
  query: DialectQueryResolution
  mapper?: ValueMapper
  state: SelectState
}): SelectAst {
  const { handle, query, state } = options
  const info = handle.getTableMetadata()
  recordQueryRelation(info.relation, handle)
  const handles = [handle, ...state.joinedHandles]
  const selection =
    state.selection.length === 0 ? [{ kind: 'all' } as const] : state.selection

  const ast: SelectAst = {
    kind: 'select',
    relation: info.relation,
    selection,
    ...(state.joins.length > 0 ? { joins: state.joins } : {}),
    ...(state.where ? { where: state.where } : {}),
    ...(state.orderBy.length > 0 ? { orderBy: state.orderBy } : {}),
    ...(state.limit !== undefined ? { limit: state.limit } : {}),
    ...(state.offset !== undefined ? { offset: state.offset } : {}),
    ...(state.groupBy.length > 0 ? { groupBy: state.groupBy } : {}),
    ...(state.having ? { having: state.having } : {}),
  }

  authoredSelects.set(ast, { handles, query, mapper: options.mapper })
  return ast
}

type PreparedRelation = RelationIdentityInput & { queryAlias?: string }
type ScopeEntry = { handle: ReadSource; relation: PreparedRelation }

/** Rejects an incompatible output before compilation or native execution. */
function validateSetOutput(
  compound: Pick<SelectContext, 'mapper'>,
  left: ReturnType<typeof prepareSelectProjection>,
  right: ReturnType<typeof prepareSelectProjection>,
  index: number,
  name: string,
): void {
  if (name !== right.outputs[index].outputName)
    throw new QueryError({
      message: `Set output ${index + 1} "${name}" must have the same name and order`,
    })

  const a = left.sources[index]
  const b = right.sources[index]

  if (!a || !b || !compound.mapper)
    throw new QueryError({
      message: `Set output ${index + 1} "${name}" has no proven storage representation`,
    })

  try {
    if (
      compound.mapper.resultContract(a).setContract() !==
      compound.mapper.resultContract(b).setContract()
    )
      throw new QueryError({ message: 'Incompatible storage or result representation' })
  } catch (error) {
    if (!(error instanceof QueryError)) throw error

    throw new QueryError({
      message: `Set output ${index + 1} "${name}": ${error.message}`,
    })
  }
}

/**
 * Detects query-scope expressions without inspecting authored parameter values.
 *
 * @example
 *   hasNested({ kind: 'scalar', query: innerAst }) // true
 *
 * @param node - AST fragment to inspect recursively.
 *
 * @returns True when the fragment contains a scalar, IN, EXISTS, or outer expression.
 */
function hasNested(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false

  if (
    'kind' in node &&
    ['scalar', 'inQuery', 'exists', 'outer'].includes(String(node.kind))
  )
    return true

  return Object.entries(node).some(
    ([key, value]) =>
      key !== 'value' &&
      key !== 'values' &&
      (Array.isArray(value) ? value.some(hasNested) : hasNested(value)),
  )
}

class SelectPreparation {
  readonly handles: readonly ReadSource[]
  readonly query: DialectQueryResolution
  readonly mapper: ValueMapper | undefined
  readonly scope: readonly ScopeEntry[]
  /**
   * Loads authored context and builds the visible relation occurrences for one select.
   *
   * @example
   *   const select = new SelectPreparation(statement, node, enclosing, context)
   *
   * @param statement - Shared owner identity and alias allocator for the complete
   *   statement.
   * @param node - Select AST with application column names.
   * @param enclosing - Enclosing scopes ordered from nearest to farthest.
   * @param context - Source handles and mapping for this authored SELECT.
   */
  constructor(
    readonly statement: StatementPreparation,
    readonly node: SelectAst,
    readonly enclosing: readonly (readonly ScopeEntry[])[],
    context: AuthoredSelect,
  ) {
    for (const handle of context.handles) statement.source(handle)
    this.handles = context.handles
    this.query = context.query
    this.mapper = context.mapper

    const names = this.handles
      .map((h) => occurrenceAlias(h.getTableMetadata().relation))
      .filter((n) => n !== undefined)

    if (new Set(names).size !== names.length)
      throw new QueryError({ message: 'Duplicate relation aliases in query' })

    const nested =
      enclosing.length > 0 ||
      hasNested(node) ||
      names.length > 0 ||
      this.handles.some((h) => !isTableHandle(h))

    this.scope = this.handles.map((handle) => ({
      handle,
      relation: nested ? statement.relation(handle) : handle.getTableMetadata().relation,
    }))
  }
  /**
   * Resolves an application column against the relations visible at this query position.
   *
   * @example
   *   select.resolve({ column: 'id' }, select.scope)
   *
   * @param ref - Authored column reference to validate.
   * @param available - Visible relation occurrences, restricted for join predicates when
   *   needed.
   *
   * @returns The matching occurrence and exact application column name.
   */
  resolve(
    ref: QualifiedColumnAst,
    available: readonly ScopeEntry[] = this.scope,
  ): { entry: ScopeEntry; column: string } {
    const handle = findHandle(
      this.query,
      available.map((e) => e.handle),
      ref.relation,
    )

    return {
      entry: available.find((e) => e.handle === handle)!,
      column: findColumn(this.query, handle, ref.column, ref.relation),
    }
  }
  /**
   * Binds an application column to its resolved relation occurrence.
   *
   * @example
   *   select.column({ column: 'id' })
   *
   * @param ref - Authored column reference to bind.
   * @param available - Relation occurrences visible at this query position.
   *
   * @returns A qualified application column reference for later physical lowering.
   */
  column(
    ref: QualifiedColumnAst,
    available: readonly ScopeEntry[] = this.scope,
  ): QualifiedColumnAst {
    const found = this.resolve(ref, available)
    return { column: found.column, relation: found.entry.relation }
  }
  /**
   * Resolves a nested builder while enforcing client ownership and projection
   * requirements.
   *
   * @example
   *   select.inner(placeholder, true, select.scope)
   *
   * @param placeholder - Nested AST placeholder associated with a select builder.
   * @param single - Require one projected value for scalar and IN subqueries.
   * @param available - Current relations visible to correlations in the nested select.
   *
   * @returns A prepared nested select, with invalid ownership or projection rejected.
   */
  inner(
    placeholder: SelectAst,
    single: boolean,
    available: readonly ScopeEntry[],
  ): SelectAst {
    const builder = nestedDefinitions.get(placeholder)
    const definition = builder && selectDefinitions.get(builder)

    if (!definition)
      throw new QueryError({ message: 'Subqueries require a select builder' })

    if (definition.owner !== this.statement.owner)
      throw new QueryError({ message: 'Subqueries must share the same client scope' })

    return this.statement.prepare(
      definition.build(),
      [available, ...this.enclosing],
      single ? 'single' : 'discarded',
    )
  }
  /**
   * Resolves a correlated column in the nearest matching enclosing scope.
   *
   * @example
   *   select.outer({ column: 'id', relation: usersRelation })
   *
   * @param ref - Outer column reference with its authored relation identity.
   *
   * @returns A column expression bound to the enclosing relation occurrence.
   */
  outer(ref: QualifiedColumnAst): SqlExprAst {
    for (const parent of this.enclosing) {
      const matches =
        ref.relation && ('cte' in ref.relation || occurrenceAlias(ref.relation))
          ? parent.filter((e) => e.handle.getTableMetadata().relation === ref.relation)
          : this.query.findRelationMatches(
              ref.relation!,
              parent
                .map((e) => e.handle)
                .filter(isTableHandle)
                .filter((h) => !occurrenceAlias(h.getTableMetadata().relation)),
            )

      if (matches.length > 0) return { kind: 'column', ...this.column(ref, parent) }
    }

    throw new QueryError({
      message: 'Outer column is not available in an enclosing scope',
    })
  }
  /**
   * Resolves expression columns, correlations, and nested scalar queries.
   *
   * @example
   *   select.expression(scalarExpression, select.scope)
   *
   * @param expr - Authored expression to bind to query scopes.
   * @param available - Relations visible to this expression and its nested queries.
   *
   * @returns An expression with resolved sources and prepared nested selects.
   */
  expression(
    expr: SqlExprAst,
    available: readonly ScopeEntry[] = this.scope,
  ): SqlExprAst {
    if (expr.kind === 'scalar')
      return { kind: 'scalar', query: this.inner(expr.query, true, available) }

    if (expr.kind === 'outer') return this.outer(expr.ref)
    if (expr.kind === 'column') return { kind: 'column', ...this.column(expr, available) }

    if ('arg' in expr)
      return { ...expr, arg: { kind: 'column', ...this.column(expr.arg, available) } }

    return expr
  }
  /**
   * Resolves expression comparisons and maps a non-NULL literal through its left source.
   *
   * @example
   *   select.comparison(comparisonAst, select.scope)
   *
   * @param pred - Expression comparison whose parameter value is still authored.
   * @param available - Relations visible to both sides of the comparison.
   *
   * @returns A resolved comparison with its literal mapped once when a source exists.
   */
  comparison(
    pred: Extract<PredicateAst, { kind: 'exprCmp' }>,
    available: readonly ScopeEntry[],
  ): PredicateAst {
    const left = this.expression(pred.left, available)
    let right =
      pred.right.kind === 'value' ? pred.right : this.expression(pred.right, available)
    const source = projectionValue(left, this.query)

    if (right.kind !== 'value' && this.mapper && source) {
      const other = projectionValue(right, this.query)

      if (other) this.mapper.assertComparable(source, other)
    }

    if (right.kind === 'value' && right.value !== null && this.mapper && source) {
      right = {
        kind: 'value',
        value: this.mapper.resultContract(source).mapParam(right.value),
      }
    }

    return { ...pred, left, right }
  }
  /**
   * Resolves predicate scopes and maps authored column parameters once.
   *
   * @example
   *   select.predicate(whereAst, select.scope)
   *
   * @param pred - Authored predicate, including nested queries and boolean composition.
   * @param available - Relations visible here, restricted to preceding joins for ON
   *   predicates.
   *
   * @returns A resolved predicate with mapped literals and prepared subqueries.
   */
  predicate(
    pred: PredicateAst,
    available: readonly ScopeEntry[] = this.scope,
  ): PredicateAst {
    if (pred.kind === 'exists')
      return { kind: 'exists', query: this.inner(pred.query, false, available) }

    if (pred.kind === 'inQuery') {
      const left = this.expression(pred.left, available)
      const query = this.inner(pred.query, true, available)
      const source = projectionValue(left, this.query)
      const result = prepareSelectProjection(query, this.query).source

      if (this.mapper && source && result) this.mapper.assertComparable(source, result)

      return { kind: 'inQuery', left, query }
    }

    if (pred.kind === 'exprCmp') return this.comparison(pred, available)

    if (pred.kind === 'and' || pred.kind === 'or')
      return { ...pred, preds: pred.preds.map((p) => this.predicate(p, available)) }

    if (pred.kind === 'not')
      return { kind: 'not', pred: this.predicate(pred.pred, available) }

    const left = this.resolve(pred, available)
    const source = projectionValue(
      { kind: 'column', relation: left.entry.relation, column: left.column },
      this.query,
    )

    return {
      ...pred,
      column: left.column,
      relation: left.entry.relation,
      ...(pred.right
        ? { right: this.column(pred.right, available) }
        : {
            value:
              pred.value === null || !this.mapper || !source
                ? pred.value
                : this.mapper.resultContract(source).mapParam(pred.value),
          }),
    }
  }
  /**
   * Resolves a selected source while leaving wildcard expansion to projection
   * preparation.
   *
   * @example
   *   select.selectionItem({ kind: 'all' })
   *
   * @param item - Authored wildcard, column, or expression selection.
   *
   * @returns The item bound to resolved query scopes.
   */
  selectionItem(item: SelectItemAst): SelectItemAst {
    if (item.kind === 'all')
      return {
        ...item,
        ...(item.relation
          ? {
              relation: this.scope.find(
                (entry) =>
                  entry.handle === findHandle(this.query, this.handles, item.relation),
              )!.relation,
            }
          : {}),
      }

    if (item.kind === 'column') return { ...item, ...this.column(item) }

    return { ...item, expr: this.expression(item.expr) }
  }
  /**
   * Resolves the select clauses and prepares one shared output projection.
   *
   * @example
   *   select.prepare('single')
   *
   * @param use - Rows require unique names, single requires one output, and discarded
   *   permits duplicates.
   *
   * @returns A resolved select whose projection is shared with compilation and execution.
   */
  prepare(use: ProjectionUse): SelectAst {
    const { node } = this
    const selection = node.selection.map((item) => this.selectionItem(item))
    const result: SelectAst = {
      ...node,
      relation: this.scope[0].relation,
      selection,
      ...(node.joins
        ? {
            joins: node.joins.map((j, i) => ({
              ...j,
              relation: this.scope[i + 1].relation,
              on: this.predicate(j.on, this.scope.slice(0, i + 2)),
              ...(j.reference
                ? {
                    reference: {
                      relation: j.reference.relation,
                      occurrence:
                        this.scope[
                          this.handles.indexOf(
                            findHandle(this.query, this.handles, j.reference.occurrence),
                          )
                        ].relation,
                    },
                  }
                : {}),
            })),
          }
        : {}),
      ...(node.where ? { where: this.predicate(node.where) } : {}),
      ...(node.having ? { having: this.predicate(node.having) } : {}),
      ...(node.orderBy
        ? { orderBy: node.orderBy.map((c) => ({ ...c, ...this.column(c) })) }
        : {}),
      ...(node.groupBy ? { groupBy: node.groupBy.map((c) => this.column(c)) } : {}),
    }

    const projection = prepareSelectProjection(result, this.query, use)

    if (this.mapper && use !== 'discarded') projection.validate(this.mapper)

    return projection.node
  }
}

class StatementPreparation {
  readonly definitions: SelectCteAst[] = []
  readonly included = new Set<ReadSource>()
  private readonly visiting = new Set<ReadSource>()
  private readonly names = new Map<string, ReadSource>()
  private activeSelf: ReadSource | undefined
  private inDefinition = false
  include(source: ReadSource): void {
    source = cteBase(source)

    if (recursiveSelfHandles.has(source))
      throw new QueryError({ message: 'Recursive self escaped its definition' })

    if (this.included.has(source)) return

    if (this.visiting.has(source))
      throw new QueryError({ message: 'Invalid CTE dependency cycle' })

    const definition = cteDefinitions.get(source)

    if (!definition || definition.owner !== this.owner)
      throw new QueryError({ message: 'CTEs must share the same client scope' })

    const key = definition.name.replace(/[A-Z]/g, (character) => character.toLowerCase())
    const existing = this.names.get(key)

    if (existing && existing !== source)
      throw new QueryError({ message: 'Duplicate CTE definition name' })

    this.names.set(key, source)
    this.visiting.add(source)
    const previous = this.inDefinition
    const enclosingSelf = this.activeSelf
    this.activeSelf = undefined
    this.inDefinition = true
    const initialNode = authoredSelect(definition.initial, this.owner)
    const context = authoredSelects.get(initialNode)
    const initial = this.prepare(initialNode, [])

    if (!context) throw new InvariantError('Missing CTE SELECT context')

    const left = prepareSelectProjection(initial, context.query)
    let recursive: SelectCteAst['recursive']

    if (definition.recursive) {
      const previousSelf = this.activeSelf
      this.activeSelf = definition.self
      const rightNode = this.prepare(authoredSelect(definition.recursive, this.owner), [])
      this.activeSelf = previousSelf
      const right = prepareSelectProjection(rightNode, context.query)

      if (left.outputs.length !== right.outputs.length)
        throw new QueryError({ message: 'Recursive CTE output count must match' })

      left.outputs.forEach((output, index) =>
        validateSetOutput(context, left, right, index, output.outputName),
      )

      recursive = { query: rightNode, union: definition.union ?? 'all' }
    }

    this.inDefinition = previous
    this.activeSelf = enclosingSelf
    this.visiting.delete(source)
    this.included.add(source)

    this.definitions.push({
      name: definition.name,
      columns: left.outputs.map((o) => o.sqlName),
      initial,
      ...(recursive ? { recursive } : {}),
    })
  }
  source(handle: ReadSource): void {
    const source = cteBase(handle)

    if (!cteDefinitions.has(source)) return
    if (source === this.activeSelf) return

    if (recursiveSelfHandles.has(source))
      throw new QueryError({ message: 'Recursive self escaped its definition' })

    if (this.inDefinition) this.include(source)
    else if (!this.included.has(source))
      throw new QueryError({
        message: 'CTE source is unavailable; attach it with db.with()',
      })
  }
  private sequence = 0
  /**
   * Starts statement-wide relation aliases for one client scope.
   *
   * @example
   *   const statement = new StatementPreparation(executor)
   *
   * @param owner - Executor identity that every nested select must share.
   */
  constructor(readonly owner: object) {}
  /**
   * Assigns a unique SQL occurrence alias and records its source handle.
   *
   * @example
   *   statement.relation(users)
   *
   * @param handle - Table occurrence that needs an alias within this statement.
   *
   * @returns A relation occurrence with source provenance and a fresh query alias.
   */
  relation(handle: ReadSource): PreparedRelation {
    const relation = {
      ...handle.getTableMetadata().relation,
      queryAlias: `__stratom_q${this.sequence++}`,
    }

    recordQueryRelation(relation, handle)
    return relation
  }
  /**
   * Prepares one select with statement-wide aliases and its visible enclosing scopes.
   *
   * @example
   *   statement.prepare(node, [], 'rows')
   *
   * @param node - Select AST with application column names.
   * @param enclosing - Nearest enclosing scope first, used to resolve outer references.
   * @param use - Rows require unique names, single requires one output, and discarded
   *   permits duplicates.
   *
   * @returns A scope-resolved select with a prepared projection.
   */
  prepare(
    node: SelectAst,
    enclosing: readonly (readonly ScopeEntry[])[],
    use: ProjectionUse = 'rows',
  ): SelectAst {
    const context = authoredSelects.get(node)

    if (!context) throw new InvariantError('Missing authored select context')

    for (const source of cteAttachments.get(context.query) ?? []) this.include(source)

    if ('operator' in context) return this.prepareCompound(node, context, enclosing, use)

    return new SelectPreparation(this, node, enclosing, context).prepare(use)
  }
  /** Prepares sibling operands with the same permitted enclosing scopes. */
  prepareCompound(
    node: SelectAst,
    compound: AuthoredCompound,
    enclosing: readonly (readonly ScopeEntry[])[],
    use: ProjectionUse,
  ): SelectAst {
    const left = this.prepare(compound.left, enclosing)
    const right = this.prepare(compound.right, enclosing)
    const leftProjection = prepareSelectProjection(left, compound.query)
    const rightProjection = prepareSelectProjection(right, compound.query)
    const names = leftProjection.outputs.map((output) => output.outputName)

    if (!names.length || names.length !== rightProjection.outputs.length)
      throw new QueryError({
        message: 'Set operands require the same nonzero output count',
      })

    for (const [index, name] of names.entries())
      validateSetOutput(compound, leftProjection, rightProjection, index, name)

    for (const term of node.orderBy ?? []) {
      if (typeof term.column !== 'string' || !names.includes(term.column))
        throw new QueryError({
          message: `Set orderBy requires a selected output name: ${term.column}`,
        })
    }

    return prepareSelectProjection(
      {
        ...node,
        relation: left.relation,
        selection: left.selection,
        compound: { operator: compound.operator, left, right },
      },
      compound.query,
      use,
    ).node
  }
}

/**
 * Resolves a complete select under its owning client and enclosing query scopes.
 *
 * @example
 *   const prepared = prepareStatement(buildSelectQuery(options), options.executor)
 *
 * @param root - Authored select AST registered with its table and mapping context.
 * @param owner - Executor identity used to reject subqueries from another client scope.
 *
 * @returns A scope-resolved select with shared projection decisions.
 */
function prepareStatement(root: SelectAst, owner: object): SelectAst {
  const preparation = new StatementPreparation(owner)
  const prepared = preparation.prepare(root, [])
  return preparation.definitions.length
    ? { ...prepared, with: preparation.definitions }
    : prepared
}

/**
 * Resolves write filters through select scope rules without exposing the temporary
 * projection.
 *
 * @example
 *   prepareWriteScope(query, users, mapper, executor, whereAst)
 *
 * @param query - Resolved relation lookup and dialect compilation operations.
 * @param handle - Write target whose columns are visible to the filter.
 * @param mapper - Optional client mapper for authored filter values.
 * @param owner - Executor identity required by nested selects.
 * @param where - Authored write predicate, including any nested queries.
 *
 * @returns The resolved target relation and mapped write predicate.
 */
function prepareWriteScope(
  query: DialectQueryResolution,
  handle: TableHandle,
  mapper: ValueMapper | undefined,
  owner: object,
  where: PredicateAst,
): Pick<SelectAst, 'relation' | 'where'> {
  const node: SelectAst = {
    kind: 'select',
    relation: handle.getTableMetadata().relation,
    selection: [{ kind: 'all' }],
    where,
  }

  authoredSelects.set(node, { handles: [handle], query, mapper })
  const prepared = prepareStatement(node, owner)

  if (prepared.with?.length)
    throw new QueryError({ message: 'CTE-consuming writes are not supported' })

  return { relation: prepared.relation, where: prepared.where! }
}

export type { CompoundClauses, SelectContext, SelectState, SetOperator }
export {
  buildCompoundQuery,
  buildSelectQuery,
  prepareStatement,
  prepareWriteScope,
  registerSelect,
  setOperands,
}
