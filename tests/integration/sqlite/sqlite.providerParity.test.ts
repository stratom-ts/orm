import sqlite from 'db0/connectors/node-sqlite'
import { expect, it } from 'vitest'

import { createDatabase } from '@/index'

import { valibotTables, zodTables } from '../../helpers/providerParity'
import { assertProviderParity } from '../support/providerParity'

import { withSqliteDatabase } from './sqliteIntegration'

it('should plan, store and query equivalent provider tables in the same SQLite file', async () => {
  await withSqliteDatabase(
    valibotTables,
    async ({ db, filePath, native }) => {
      const other = createDatabase({
        connector: sqlite({ path: filePath! }),
        schemas: zodTables,
      })

      try {
        await assertProviderParity(db, other, async () => {
          const columns = native.prepare("pragma table_info('notes')").all()
          expect(Object.fromEntries(columns.map((row) => [row.name, row.type]))).toEqual({
            id: 'TEXT',
            author_key: 'VARCHAR(30)',
            ticket_number: 'TEXT',
            score: 'INTEGER',
            enabled: 'BOOLEAN',
            state: 'TEXT',
            data: 'JSON',
            at: 'DATETIME',
            count: 'BIGINT',
            code: 'TEXT',
          })

          const raw = native
            .prepare('select enabled, score, data, code, count from notes order by id')
            .all()

          const stored = {
            enabled: 1,
            score: 42,
            data: '{"flags":[true,false]}',
            code: 'db-secret',
            count: 42,
          }

          expect(raw).toEqual([stored, stored])
        })
      } finally {
        await other.close()
      }
    },
    { file: true },
  )
})
