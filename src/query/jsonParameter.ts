import { QueryError } from '@/utils'

function valid(value: unknown, ancestors: Set<object>): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return true

  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0)
  if (typeof value !== 'object' || ancestors.has(value)) return false

  const array = Array.isArray(value)
  const prototype: unknown = Object.getPrototypeOf(value)

  if (array && prototype !== Array.prototype) return false
  if (!array && prototype !== null && prototype !== Object.prototype) return false

  const keys = Reflect.ownKeys(value)

  // Arrays have one non-enumerable own property in addition to their indices.
  if (array && keys.length !== value.length + 1) return false

  ancestors.add(value)
  const ok = keys.every((key, index) => {
    if (typeof key !== 'string') return false
    if (array && key === 'length') return true
    if (array && key !== String(index)) return false

    const descriptor = Object.getOwnPropertyDescriptor(value, key)!

    return (
      descriptor.enumerable && 'value' in descriptor && valid(descriptor.value, ancestors)
    )
  })

  ancestors.delete(value)
  return ok
}

/** Reject values that built-in JSON serialization would silently change or discard. */
export function assertJsonParameter(value: unknown): void {
  if (value !== null && (typeof value !== 'object' || !valid(value, new Set())))
    throw new QueryError({
      message:
        'JSON parameter cannot preserve this value. Use explicit parameter and result mappings.',
    })
}
