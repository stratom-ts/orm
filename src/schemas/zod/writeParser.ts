import { z } from 'zod'

import type { WriteParser } from '@/schemas/writeParser'
import type { ValidationError } from '@/utils'
import type { Field } from '@/zod'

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

function zodWriteParser(shape: Record<string, Field>): WriteParser {
  return ({ columns, input }) => {
    const fields = Object.fromEntries(
      Array.from(columns, ([name, requirement]) => {
        const field = shape[name]
        return [name, requirement === 'optional' ? field.optional() : field]
      }),
    )

    const result = z.object(fields).safeParse(input)

    if (result.success) return { success: true, output: result.data }

    const [first, ...rest] = result.error.issues.map((issue) =>
      validationIssue(issue, input),
    )

    return { success: false, issues: [first, ...rest], cause: result.error }
  }
}

export { zodWriteParser }
