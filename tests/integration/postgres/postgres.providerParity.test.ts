import { beforeAll, expect, it } from 'vitest'

import { valibotTables, zodTables } from '../../helpers/providerParity'
import { assertProviderParity } from '../support/providerParity'

import { waitForPostgres } from './postgres.setup'
import { withPostgresDatabase } from './postgresIntegration'

beforeAll(waitForPostgres)

it('should plan, store and query equivalent provider tables in the same PostgreSQL schema', async () => {
  await withPostgresDatabase(
    valibotTables,
    async ({ db, createDatabase, admin, schema }) => {
      await assertProviderParity(db, createDatabase(zodTables), async () => {
        const columns = await admin.query<{ column_name: string; data_type: string }>(
          "select column_name,data_type from information_schema.columns where table_schema=$1 and table_name='notes'",
          [schema],
        )

        expect(
          Object.fromEntries(columns.rows.map((row) => [row.column_name, row.data_type])),
        ).toEqual({
          id: 'text',
          author_key: 'character varying',
          ticket_number: 'text',
          score: 'bigint',
          enabled: 'boolean',
          state: 'text',
          data: 'jsonb',
          at: 'timestamp with time zone',
          count: 'numeric',
          code: 'text',
        })

        const raw = await admin.query(
          `select enabled, score::text, data, code, count::text from "${schema}".notes order by id`,
        )

        const stored = {
          enabled: true,
          score: '42',
          data: { flags: [true, false] },
          code: 'db-secret',
          count: '42',
        }

        expect(raw.rows).toEqual([stored, stored])
      })
    },
  )
})
