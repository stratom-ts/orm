import type { ColumnMetadata } from './index.js'

// onUpdate is a legacy Valibot-only metadata field with no portable SQL semantics.
type ColumnOptions = Omit<ColumnMetadata, 'kind' | 'onUpdate'>

type CompatibleReference<Input, Output, TargetInput, TargetOutput> =
  NonNullable<Output> extends NonNullable<TargetOutput>
    ? NonNullable<Input> extends NonNullable<TargetInput>
      ? unknown
      : never
    : never

export type { ColumnOptions, CompatibleReference }
