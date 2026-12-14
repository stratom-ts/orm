import { expect, it } from 'vitest'

import { encodeCompletion } from '@/ddl/migrationHistoryCodec'

it('should reject inconsistent completions before writing a history record', () => {
  for (const facts of [
    { verified: false, outcome: 'unchanged' },
    { verified: true, outcome: 'rolledBack', completedActions: [0] },
    { verified: false, stage: 'ddl', outcome: 'rolledBack' },
    { verified: false, stage: 'ddl', outcome: 'unchanged', rolledBackActions: [0] },
    { verified: true, outcome: 'applied', completedActions: [1] },
  ] as const)
    expect(() => encodeCompletion(facts, 1)).toThrow(
      expect.objectContaining({ stage: 'history' }),
    )
})
