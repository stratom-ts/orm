/**
 * Combine already encoded output alternatives without quoting each child again.
 * Repeated escaping makes fingerprint size grow exponentially with nesting depth.
 */
export function canonical(options: readonly string[]): unknown[] {
  return [...new Set(options)].sort().map((option) => JSON.parse(option) as unknown)
}
