import { getWriteParser } from '@/defineTable'
import { getColumnMetadata } from '@/schemas'
import { extractStorageFacts } from '@/schemas/valibot'
import type { WriteColumns } from '@/schemas/writeParser'
import type { TableHandle } from '@/types'
import type { ValidationOperation } from '@/utils'
import { ValidationError } from '@/utils'

/** Writable columns in schema order, with omission rules for this operation. */
function writeColumns(handle: TableHandle, operation: ValidationOperation): WriteColumns {
  const columns = new Map<string, 'required' | 'optional'>()
  for (const [name, schema] of Object.entries(handle.getSchema().entries)) {
    const metadata = getColumnMetadata(schema)
    const generation = metadata?.generation

    if (
      generation?.kind === 'computed' ||
      (generation?.kind === 'identity' && generation.mode === 'always')
    )
      continue

    if (operation === 'update' && metadata?.readonly) continue

    const optional =
      operation === 'update' ||
      extractStorageFacts(schema).omitOnInsert ||
      (generation?.kind === 'identity' && generation.mode === 'byDefault') ||
      metadata?.databaseDefault !== undefined

    columns.set(name, optional ? 'optional' : 'required')
  }

  return columns
}

function parseWrite(
  handle: TableHandle,
  operation: ValidationOperation,
  columns: WriteColumns,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const result = getWriteParser(handle)({ operation, columns, input })

  if (!result.success) {
    throw new ValidationError({
      table: handle.getTableMetadata().name,
      operation,
      issues: result.issues,
    })
  }

  return result.output
}

type ValidationIssue = ValidationError['issues'][number]

function validationIssue(
  input: unknown,
  type: string,
  expected: string,
  received: string,
  message: string,
  path?: ValidationIssue['path'],
): ValidationIssue {
  return {
    kind: 'schema',
    type,
    input,
    expected,
    received,
    message,
    ...(path ? { path } : {}),
  }
}

function columnPath(
  input: Record<string, unknown>,
  key: string,
  origin: 'key' | 'value',
): NonNullable<ValidationIssue['path']> {
  return [{ type: 'object', origin, input, key, value: input[key] }]
}

function receivedType(input: unknown): string {
  return input === null ? 'null' : Array.isArray(input) ? 'Array' : typeof input
}

function assertObjectInput(
  table: string,
  operation: ValidationOperation,
  input: unknown,
): asserts input is Record<string, unknown> {
  if (input !== null && typeof input === 'object' && !Array.isArray(input)) return

  const noun = operation === 'insert' ? 'row' : 'patch'
  throw new ValidationError({
    table,
    operation,
    issues: [
      validationIssue(
        input,
        'object',
        'Object',
        receivedType(input),
        `expected a plain object ${noun}`,
      ),
    ],
  })
}

function assertWritableKeys(
  table: string,
  operation: ValidationOperation,
  input: Record<string, unknown>,
  columns: WriteColumns,
): void {
  const writable = operation === 'insert' ? 'insertable' : 'updatable'
  for (const key of Object.keys(input)) {
    const requirement = columns.get(key)

    if (!requirement) {
      throw new ValidationError({
        table,
        operation,
        issues: [
          validationIssue(
            input,
            'object',
            `known ${writable} column`,
            key,
            `unknown or non-${writable} column "${key}"`,
            columnPath(input, key, 'key'),
          ),
        ],
      })
    }

    if (
      operation === 'insert' &&
      requirement === 'required' &&
      input[key] === undefined
    ) {
      throw new ValidationError({
        table,
        operation,
        issues: [
          validationIssue(
            undefined,
            'undefined',
            'defined value',
            'undefined',
            `column "${key}" cannot be undefined`,
            columnPath(input, key, 'value'),
          ),
        ],
      })
    }
  }
}

/**
 * Validates a single insert row; throws {@link ValidationError} on failure.
 *
 * @example
 *   const cleaned = validateInsertRow(User, { name: 'Alice', email: 'a@b.com' })
 *
 * @param handle - Table handle for schema derivation.
 * @param row - Raw row object to validate.
 *
 * @returns Cleaned row with only insertable columns
 *
 * @throws ValidationError - When the row fails validation
 */
function validateInsertRow(handle: TableHandle, row: unknown): Record<string, unknown> {
  const table = handle.getTableMetadata().name
  assertObjectInput(table, 'insert', row)
  const columns = writeColumns(handle, 'insert')
  assertWritableKeys(table, 'insert', row, columns)
  const output = parseWrite(handle, 'insert', columns, row)

  // Preserve authored order, then append concrete application defaults.
  const cleaned: Record<string, unknown> = {}
  for (const key of Object.keys(row)) {
    if (key in output) cleaned[key] = output[key]
  }

  for (const [key, value] of Object.entries(output)) {
    if (value !== undefined && !(key in cleaned)) cleaned[key] = value
  }

  return cleaned
}

/** Validates an update patch while preserving caller-owned structured values. */
function validateUpdatePatchWithStructuredValues(
  handle: TableHandle,
  patch: unknown,
  isStructuredValue: (value: unknown) => boolean,
): Record<string, unknown> {
  const table = handle.getTableMetadata().name
  assertObjectInput(table, 'update', patch)
  const columns = writeColumns(handle, 'update')
  const literalColumns = new Map(columns)

  // Exclude structured fields from both schema and input so defaults cannot run on them.
  const authored = Object.entries(patch)
  const literalPatch = Object.fromEntries(authored)
  for (const [key, value] of authored) {
    if (!isStructuredValue(value)) continue

    literalColumns.delete(key)
    delete literalPatch[key]
  }

  // On updates native validation failures take precedence over forbidden keys.
  const output = parseWrite(handle, 'update', literalColumns, literalPatch)
  assertWritableKeys(table, 'update', patch, columns)

  const cleaned: Record<string, unknown> = {}
  // A transform can change the patch. Restore only the entries checked after parsing.
  for (const [key, value] of Object.entries(patch)) {
    const cleanedValue = isStructuredValue(value) ? value : output[key]

    if (cleanedValue !== undefined) cleaned[key] = cleanedValue
  }

  if (Object.keys(cleaned).length === 0) {
    throw new ValidationError({
      table,
      operation: 'update',
      issues: [
        validationIssue(
          patch,
          'object',
          'non-empty patch',
          'empty object',
          'patch must include at least one column',
        ),
      ],
    })
  }

  return cleaned
}

/**
 * Validates an update patch; throws {@link ValidationError} on failure.
 * Rejects empty patches and unknown keys.
 *
 * @example
 *   const cleaned = validateUpdatePatch(User, { name: 'Bob' })
 *
 * @param handle - Table handle for schema derivation.
 * @param patch - Raw patch object to validate.
 *
 * @returns Cleaned patch with only updatable columns
 *
 * @throws ValidationError - When the patch fails validation
 */
function validateUpdatePatch(
  handle: TableHandle,
  patch: unknown,
): Record<string, unknown> {
  return validateUpdatePatchWithStructuredValues(handle, patch, () => false)
}

export {
  writeColumns,
  validateInsertRow,
  validateUpdatePatch,
  validateUpdatePatchWithStructuredValues,
}
