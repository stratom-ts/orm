import type { ValidationError, ValidationOperation } from '@/utils'

type WriteColumns = ReadonlyMap<string, 'required' | 'optional'>

/** Parses writable literal fields. The caller owns key checks and structured values. */
type WriteParser = (request: {
  operation: ValidationOperation
  columns: WriteColumns
  input: Record<string, unknown>
}) =>
  | { success: true; output: Record<string, unknown> }
  | { success: false; issues: ValidationError['issues']; cause?: unknown }

export type { WriteColumns, WriteParser }
