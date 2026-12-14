import { expect, it } from 'vitest'

import { encodeCompletion } from '@/ddl/migrationHistoryCodec'

it('should reject inconsistent completions before writing a history record', () => {
  for (const facts of [
    { verified: false, stage: 'ddl', outcome: 'rolledBack' },
    { verified: false, stage: 'ddl', outcome: 'unchanged', rolledBackActions: [0] },
    { verified: true, outcome: 'applied', completedActions: [1] },
  ] as const)
    expect(() => encodeCompletion(facts, 1)).toThrow(
      expect.objectContaining({ stage: 'history' }),
    )

  const invalid = 'Invalid migration history evidence'

  // @ts-expect-error An unverified completion must identify the failing stage.
  expect(() => encodeCompletion({ verified: false, outcome: 'unchanged' }, 1)).toThrow(
    invalid,
  )

  // @ts-expect-error A rollback cannot be verified success.
  expect(() => encodeCompletion({ verified: true, outcome: 'rolledBack' }, 1)).toThrow(
    invalid,
  )
})
