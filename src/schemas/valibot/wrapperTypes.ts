const WRAPPER_NAMES = [
  'optional',
  'exact_optional',
  'undefinedable',
  'nullable',
  'nullish',
  'non_optional',
  'non_nullable',
  'non_nullish',
] as const

export type WrapperType = (typeof WRAPPER_NAMES)[number]

export const WRAPPER_TYPES: ReadonlySet<string> = new Set(WRAPPER_NAMES)
