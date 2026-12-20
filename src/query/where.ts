import type { ComparisonOp, PredicateAst } from '@/dialects'
import type { ColumnRef } from '@/types'
import { QueryError } from '@/utils'

import type { ExpressionBuilder } from './expressions'
import { and, cmp, eb } from './expressions'

/** Extract the JS type from a ColumnRef. Falls back to `unknown` for bare strings. */
type InferColumnValue<T> =
  T extends ColumnRef<string, string, infer TType> ? TType : unknown

type WherePredicate =
  | PredicateAst
  | ((builder: ExpressionBuilder) => PredicateAst)
  | Record<string, unknown>

type WhereArguments =
  | [predicate: WherePredicate]
  | [column: ColumnRef | string, op: ComparisonOp, value: unknown]

/**
 * Checks whether a value is a predicate AST node.
 *
 * @param value - Value to inspect.
 */
function isPredicateAst(value: unknown): value is PredicateAst {
  if (typeof value !== 'object' || value === null || !('kind' in value)) return false

  const kind = value.kind
  return (
    typeof kind === 'string' &&
    ['cmp', 'and', 'or', 'not', 'exists', 'inQuery', 'exprCmp'].includes(kind)
  )
}

/**
 * Normalizes supported where inputs into a predicate AST.
 *
 * @param input - Where input to normalize.
 */
function normalizeWhere(
  input: WherePredicate | [ColumnRef | string, ComparisonOp, unknown],
): PredicateAst {
  if (typeof input === 'function') return input(eb)

  if (Array.isArray(input)) {
    const [column, op, value] = input
    return cmp(column, op, value)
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
