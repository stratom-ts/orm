import type { ComparisonOp, PredicateAst } from '@/dialects'
import type { ColumnRef } from '@/types'
import { QueryError } from '@/utils'

import type { ExpressionBuilder } from './expressions'
import { and, cmp, colRef, eb } from './expressions'

/** Extract the JS type from a ColumnRef. Falls back to `unknown` for bare strings. */
type InferColumnValue<T> =
  T extends ColumnRef<string, string, infer TType> ? TType : unknown

type WherePredicate =
  | PredicateAst
  | ((builder: ExpressionBuilder) => PredicateAst)
  | Record<string, unknown>

type WhereComparison =
  | [column: ColumnRef | string, op: ComparisonOp, value: unknown]
  | [column: ColumnRef | string, op: 'in', values: readonly unknown[]]

type WhereArguments = [predicate: WherePredicate] | WhereComparison

function isNode(value: unknown): value is Record<string, unknown> & { kind: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'kind' in value &&
    typeof value.kind === 'string'
  )
}

function isSelect(value: unknown): boolean {
  return isNode(value) && value.kind === 'select'
}

function isComparisonOp(value: unknown): value is ComparisonOp {
  return (
    typeof value === 'string' && ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'].includes(value)
  )
}

function hasComparisonOperands(value: Record<string, unknown>): boolean {
  const { right } = value

  if (typeof value.column !== 'string') return false
  if (right === undefined) return 'value' in value

  return (
    typeof right === 'object' &&
    right !== null &&
    'column' in right &&
    typeof right.column === 'string'
  )
}

function isNonEmptyArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value) && value.length > 0
}

function hasListOperands({ left, values }: Record<string, unknown>): boolean {
  return (
    isNode(left) &&
    left.kind === 'column' &&
    typeof left.column === 'string' &&
    Array.isArray(values)
  )
}

function hasExpressionOperands({ left, op, right }: Record<string, unknown>): boolean {
  return isNode(left) && isComparisonOp(op) && isNode(right)
}

/** A filter may have a kind column. Only consume it as a node with the matching fields. */
function isPredicateAst(value: unknown): value is PredicateAst {
  if (!isNode(value)) return false

  const only = (...fields: string[]) =>
    Object.keys(value).every((key) => key === 'kind' || fields.includes(key))

  switch (value.kind) {
    case 'and':
    case 'or':
      return (
        only('preds') && isNonEmptyArray(value.preds) && value.preds.every(isPredicateAst)
      )
    case 'not':
      return only('pred') && isPredicateAst(value.pred)
    case 'exists':
      return isSelect(value.query) && only('query')
    case 'inList':
      return hasListOperands(value) && only('left', 'values')
    case 'inQuery':
      return isNode(value.left) && isSelect(value.query) && only('left', 'query')
    case 'exprCmp':
      return hasExpressionOperands(value) && only('left', 'op', 'right')
    case 'cmp':
      return (
        isComparisonOp(value.op) &&
        hasComparisonOperands(value) &&
        only('column', 'relation', 'op', 'value', 'right')
      )
    default:
      return false
  }
}

/**
 * Normalizes supported where inputs into a predicate AST.
 *
 * @param input - Where input to normalize.
 */
function normalizeWhere(input: WherePredicate | WhereComparison): PredicateAst {
  if (typeof input === 'function') return input(eb)

  if (Array.isArray(input)) {
    const [column, op, value] = input

    if (op !== 'in') return cmp(column, op, value)
    if (!Array.isArray(value)) throw new QueryError({ message: 'IN requires an array' })

    return { kind: 'inList', left: colRef(column), values: Array.from<unknown>(value) }
  }

  if (isPredicateAst(input)) {
    return input
  }

  const entries = Object.entries(input)

  if (entries.length === 0) {
    throw new QueryError({ message: 'where({}) requires at least one key' })
  }

  const preds = entries.map(([column, value]) => cmp(column, 'eq', value))
  return preds.length === 1 ? preds[0] : and(...preds)
}

/**
 * Combines an existing predicate with a new one using AND.
 *
 * @example
 *   mergeWhere(existingPred, newPred) // AND(existingPred, newPred)
 *   mergeWhere(undefined, newPred) // newPred
 *
 * @param existing - Existing predicate, or `undefined` if none.
 * @param next - New predicate to combine.
 *
 * @returns Combined predicate, or `next` when `existing` is undefined
 */
function mergeWhere(
  existing: PredicateAst | undefined,
  next: PredicateAst,
): PredicateAst {
  return existing ? and(existing, next) : next
}

function appendWhere(
  where: PredicateAst | undefined,
  args: WhereArguments,
): PredicateAst {
  return mergeWhere(where, normalizeWhere(args.length === 1 ? args[0] : args))
}

export type { InferColumnValue, WhereArguments }
export { appendWhere, mergeWhere }
