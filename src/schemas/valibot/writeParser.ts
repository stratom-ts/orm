import type { ObjectEntries } from 'valibot'
import { object, optional, safeParse } from 'valibot'

import type { TableSchema } from '../tableSchema'
import type { WriteParser } from '../writeParser'

/** Derives the native object schema in declaration order for each write. */
function valibotWriteParser(schema: TableSchema): WriteParser {
  return ({ columns, input }) => {
    const entries: ObjectEntries = {}
    for (const [name, requirement] of columns) {
      const field = schema.entries[name]
      // Rewrapping these would hide defaults or change explicit undefined handling.
      entries[name] =
        requirement === 'optional' &&
        field.type !== 'optional' &&
        field.type !== 'exact_optional' &&
        field.type !== 'nullish'
          ? optional(field)
          : field
    }

    return safeParse(object(entries), input)
  }
}

export { valibotWriteParser }
