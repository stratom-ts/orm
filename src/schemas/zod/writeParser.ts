import { z } from 'zod'

import type { TableColumns } from '@/schemas/tableColumns'
import type { WriteParser } from '@/schemas/writeParser'
import type { ValidationError } from '@/utils'
import type { Field } from '@/zod'

import { synchronous } from './storageCodec'

type Issue = ValidationError['issues'][number]

/** Preserve the existing path and message surface alongside the native ZodError. */
function validationIssue(issue: z.core.$ZodIssue, input: Record<string, unknown>): Issue {
  const [key, ...rest] = issue.path
  const value = typeof key === 'string' ? input[key] : undefined
  return {
    kind: 'schema',
    type: issue.code,
    input: value,
    expected: issue.code === 'invalid_type' ? issue.expected : null,
    received: typeof value,
    message: issue.message,
    path: [
      { type: 'object', origin: 'value', input, key: String(key), value },
      ...rest.map((part) => ({
        type: 'unknown' as const,
        origin: 'value' as const,
        input: value,
        key: part,
        value: undefined,
      })),
    ],
  }
}

function requiredInsertOutputs(table: TableColumns): string[] {
  // A prefault or transform can still produce undefined. Only SQL can supply
  // such a missing value, and only when the column has a database source.
  return [...table]
    .filter(
      ([, { facts, metadata }]) =>
        !facts.nullable && !metadata?.databaseDefault && !metadata?.generation,
    )
    .map(([name]) => name)
}

function zodWriteParser(shape: Record<string, Field>, table: TableColumns): WriteParser {
  const requiredOutputs = requiredInsertOutputs(table)
  return ({ columns, input, operation }) => {
    const fields: Record<string, Field> = {}
    for (const [name, requirement] of columns) {
      // Even an optional wrapper around a Zod default can run its factory.
      if (operation === 'update' && !Object.hasOwn(input, name)) continue

      const field = shape[name]
      fields[name] =
        requirement === 'optional' && !table.get(name)?.facts.omitOnInsert
          ? field.optional()
          : field
    }

    const schema = z.object(fields)
    const validator =
      operation === 'insert'
        ? schema.superRefine((row, ctx) => {
            for (const name of requiredOutputs) {
              if (row[name] === undefined)
                ctx.addIssue({
                  code: 'custom',
                  path: [name],
                  message: 'expected a defined value for a NOT NULL column',
                })
            }
          })
        : schema

    const result = synchronous(
      () => validator.safeParse(input, { jitless: true }),
      operation,
    )

    if (result.success) {
      // An absent value leaves the database in charge of its default.
      const output = Object.fromEntries(
        Object.entries(result.data).filter(([, value]) => value !== undefined),
      )

      return { success: true, output }
    }

    const [first, ...rest] = result.error.issues.map((issue) =>
      validationIssue(issue, input),
    )

    return { success: false, issues: [first, ...rest], cause: result.error }
  }
}

export { zodWriteParser }
