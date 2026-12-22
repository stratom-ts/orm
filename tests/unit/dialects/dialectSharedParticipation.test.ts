import { expect, it } from 'vitest'

import {
  postgresOperationSessionContractShard,
  postgresSemanticContractShard,
} from './postgresSharedShards'
import {
  sqliteOperationSessionContractShard,
  sqliteSemanticContractShard,
} from './sqliteSharedShards'

const members = [
  {
    name: 'PostgreSQL',
    semantic: postgresSemanticContractShard,
    operationSession: postgresOperationSessionContractShard,
  },
  {
    name: 'SQLite',
    semantic: sqliteSemanticContractShard,
    operationSession: sqliteOperationSessionContractShard,
  },
] as const

it('should keep shared query core and value mapping supported for both production members', () => {
  for (const member of members) {
    expect(member.semantic.query.core.state).toBe('supported')
    expect(member.semantic.query.valueMapping.state).toBe('supported')
  }
})

it('should keep whole-plan lowering and rejection cases supported for both production members', () => {
  for (const member of members) {
    const migration = member.semantic.migration

    expect(migration.state).toBe('supported')
    expect(migration.input.unsupportedLowering.state).toBe('supported')
  }
})

it('should provide common and controlled provider migration cases for both members', () => {
  for (const member of members) {
    const operationSession = member.operationSession.operationSession

    expect(operationSession.state).toBe('supported')
    expect(operationSession.common.state).toBe('supported')
    expect(operationSession.controlled.state).toBe('supported')
    expect(operationSession.controlled.input.migration.state).toBe('supported')
  }
})

it('should declare SQLite right joins unsupported with a pre-execution rejection case', () => {
  const rightJoin =
    sqliteSemanticContractShard.query.scenarios['select.join.right'].support

  expect(rightJoin.state).toBe('unsupported')
  expect(rightJoin.reason.trim()).not.toBe('')
  expect(rightJoin.expectedMessage.trim()).not.toBe('')
  expect(rightJoin.input.node.kind).toBe('select')
})
