/**
 * Combine already encoded output alternatives without quoting each child again.
 * Repeated escaping makes fingerprint size grow exponentially with nesting depth.
 */
function canonical(options: readonly string[]): unknown[] {
  return [...new Set(options)].sort().map((option) => JSON.parse(option) as unknown)
}

type Fields = [string, unknown[]][]

const NULL = JSON.stringify(['literal', null])
const UNDEFINED = JSON.stringify(['undefined'])

function closedFields(outputs: string[]): Fields | undefined {
  if (outputs.length !== 1) return undefined

  // Only the two-part object encoding excludes a catchall.
  const shape = JSON.parse(outputs[0]) as [string, Fields, unknown?]
  return shape[0] === 'object' && shape.length === 2 ? shape[1] : undefined
}

function intersectionOutput(left: string[], right: string[]): string[] {
  const a = closedFields(left)
  const b = closedFields(right)

  if (a && b) {
    const fields = [...a, ...b]
    const names = new Set(fields.map(([name]) => name))

    if (names.size === fields.length) {
      fields.sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
      return [JSON.stringify(['object', fields])]
    }
  }

  return [JSON.stringify(['intersection', [canonical(left), canonical(right)]])]
}

function isJsonPrimitive(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
}

function literalOutput(values: readonly unknown[], bypass = false): string[] | undefined {
  if (!values.every(isJsonPrimitive)) return undefined

  return values.map((value) =>
    JSON.stringify(bypass && value !== null ? [typeof value] : ['literal', value]),
  )
}

type NestedOutput<S> = (schema: S) => string[] | undefined

function objectShape(fields: Fields, rest?: string[]): string[] {
  return [JSON.stringify(rest ? ['object', fields, canonical(rest)] : ['object', fields])]
}

function recordShape(
  keys: string[],
  values: string[],
  partial = false,
): string[] | undefined {
  if (keys.includes(UNDEFINED)) return undefined

  return [
    JSON.stringify([
      partial ? 'partialRecord' : 'record',
      [canonical(keys), canonical(values)],
    ]),
  ]
}

// Missing array positions become null in JSON. Omitted object keys stay absent.
function slot(values: string[] | undefined) {
  return values && !values.includes(UNDEFINED) ? canonical(values) : undefined
}

function arrayShape(values: string[] | undefined): string[] | undefined {
  const item = slot(values)
  return item && [JSON.stringify(['array', item])]
}

function tupleShape<S>(
  items: readonly S[],
  rest: S | undefined,
  nested: NestedOutput<S>,
): string[] | undefined {
  const positions = items.map((item) => slot(nested(item)))

  if (positions.includes(undefined)) return undefined
  if (!rest) return [JSON.stringify(['tuple', positions])]

  const extra = slot(nested(rest))
  return extra && [JSON.stringify(['tuple', positions, extra])]
}

/** Bound repeated expansions and recursion without retaining native schemas. */
function fingerprint<S, Context>(
  schema: S,
  initial: Context,
  alternatives: (
    item: S,
    context: Context,
    visit: (child: S, context: Context) => string[] | undefined,
  ) => string[] | undefined,
): string | undefined {
  let remaining = 4096
  const ancestors = new Set<S>()

  function visit(item: S, context: Context): string[] | undefined {
    if (--remaining < 0 || ancestors.size >= 128 || ancestors.has(item)) return undefined

    ancestors.add(item)
    const output = alternatives(item, context, visit)
    ancestors.delete(item)
    return output
  }

  const values = visit(schema, initial)?.filter((s) => s !== NULL && s !== UNDEFINED)
  return values?.length ? JSON.stringify(canonical(values)) : undefined
}

export type { Fields, NestedOutput }
export {
  canonical,
  NULL,
  UNDEFINED,
  isJsonPrimitive,
  literalOutput,
  objectShape,
  recordShape,
  arrayShape,
  tupleShape,
  intersectionOutput,
  fingerprint,
}
