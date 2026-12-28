import type { ColumnRef, Equals as Equal, Prettify } from '@/types'

import type { CompiledQuery } from './compiled'
import type { CursorTerminals } from './cursor'
import type { QueryRow, SelectQuery, projectionShape } from './subquery'

type Known<T> = 0 extends 1 & T ? false : unknown extends T ? false : true

// Compare the fields of object intersections in the same form as flat objects.
type ResultShape<T> = T extends Record<string, unknown> ? Prettify<T> : T

type CompatibleRows<L, R> =
  Equal<keyof L, keyof R> extends true
    ? false extends {
        [K in keyof L]: K extends keyof R
          ? Known<Exclude<L[K], null>> extends true
            ? Known<Exclude<R[K], null>> extends true
              ? Equal<ResultShape<Exclude<L[K], null>>, ResultShape<Exclude<R[K], null>>>
              : false
            : false
          : false
      }[keyof L]
      ? false
      : true
    : false

type OutputName<T> = T extends { alias: infer A extends string }
  ? A
  : T extends ColumnRef<string, infer C>
    ? C
    : T extends string
      ? T
      : T extends { column: infer C extends string }
        ? C
        : unknown

type Names<P extends readonly unknown[]> = { -readonly [K in keyof P]: OutputName<P[K]> }

type Shape<Q> = Q extends {
  readonly [projectionShape]?: infer P extends readonly unknown[]
}
  ? P
  : readonly unknown[]

type KnownNames<P extends readonly unknown[]> = number extends P['length']
  ? false
  : unknown extends Names<P>[number]
    ? false
    : true

type Compatible<L, P extends readonly unknown[], Q> =
  CompatibleRows<L, QueryRow<Q>> extends true
    ? KnownNames<P> extends true
      ? KnownNames<Shape<Q>> extends true
        ? Equal<Names<P>, Names<Shape<Q>>> extends true
          ? unknown
          : never
        : unknown
      : unknown
    : never

// Compatible rows already agree on non-null output. Keeping one representation
// avoids unions of equivalent object types that fail the next comparison.
type Combined<L, R> = Prettify<{
  [K in keyof L]: L[K] | (K extends keyof R ? Extract<R[K], null> : never)
}>

/** Fluent set operations capture each complete operand without changing it. */
export type SetOperations<R, P extends readonly unknown[]> = {
  union<Q extends SelectQuery<unknown>>(
    other: Q & Compatible<R, P, Q>,
  ): CompoundSelectBuilder<Combined<R, QueryRow<Q>>, P>
  unionAll<Q extends SelectQuery<unknown>>(
    other: Q & Compatible<R, P, Q>,
  ): CompoundSelectBuilder<Combined<R, QueryRow<Q>>, P>
  intersect<Q extends SelectQuery<unknown>>(
    other: Q & Compatible<R, P, Q>,
  ): CompoundSelectBuilder<Combined<R, QueryRow<Q>>, P>
  except<Q extends SelectQuery<unknown>>(
    other: Q & Compatible<R, P, Q>,
  ): CompoundSelectBuilder<R, P>
}

/** A complete SQL set expression, ordered and paginated by its selected output names. */
export type CompoundSelectBuilder<
  TResult,
  P extends readonly unknown[] = readonly unknown[],
> = SetOperations<TResult, P> & {
  stream: CursorTerminals<TResult>['stream']
  batches: CursorTerminals<TResult>['batches']
  withCursor: CursorTerminals<TResult>['withCursor']
  readonly [projectionShape]?: P
  orderBy(
    outputName: Extract<keyof TResult, string>,
    direction?: 'asc' | 'desc',
    nulls?: 'first' | 'last',
  ): CompoundSelectBuilder<TResult, P>
  limit(count: number): CompoundSelectBuilder<TResult, P>
  offset(count: number): CompoundSelectBuilder<TResult, P>
  compile(): CompiledQuery
  execute(): Promise<Prettify<TResult>[]>
  executeTakeFirst(): Promise<TResult | undefined>
  executeTakeFirstOrThrow(): Promise<TResult>
}

export type { Combined, Compatible, Shape, OutputName }
