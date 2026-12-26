import type { DialectExpressionKind, DialectExpressionResult } from '@/dialects'
import type { AnyTable } from '@/types/tableHandle'

/** Private provenance survives nesting without storing conversions in SQL AST nodes. */
export type ResultValue = (
  | { kind: 'column'; handle: AnyTable; column: string }
  | { kind: DialectExpressionKind; operand?: ResultValue }
) & { bypassNull?: boolean }

/** SQL storage, parameter encoding and final-row decoding travel as one contract. */
export type ResultContract = DialectExpressionResult & {
  standard: boolean
  setContract(): string
}
