import type { RelationIdentityInput } from '@/schemas'

import type { ColumnRef, ReadSource } from './tableHandle'

declare const cteRow: unique symbol

type CteRow<R> = { readonly [cteRow]: R }

type CteHandle<
  R = Record<string, unknown>,
  N extends string = string,
  TRelation extends RelationIdentityInput = { readonly relation: N; readonly cte: true },
> = CteRow<R> & {
  getSchema(): ReturnType<ReadSource['getSchema']>
  getTableMetadata(): { name: N; relation: TRelation }
} & (string extends keyof R
    ? unknown
    : { readonly [K in keyof R & string]: ColumnRef<N, K, R[K], TRelation> })

const cteAliases = new WeakMap<object, ReadSource>()
const cteHandles = new WeakMap<object, readonly string[]>()

export type { CteHandle, CteRow }
export { cteAliases, cteHandles }
