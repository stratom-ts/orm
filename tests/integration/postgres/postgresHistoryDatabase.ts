import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { afterEach, beforeAll } from 'vitest'

import { waitForPostgres } from './postgres.setup'
import { createAdminClient } from './postgresIntegration'

async function connectIsolated(client: Client, database: string) {
  await client.connect()
  const result = await client.query<{ name: string }>('select current_database() as name')

  if (result.rows[0].name !== database) throw new Error('Expected isolated test database')
}

// The history schema has a fixed database-wide address, shared by all application IDs.
export function useHistoryDatabase() {
  let connectionString: string
  const database = `stratom_history_${randomUUID().replaceAll('-', '')}`
  let first: Client
  let second: Client

  beforeAll(async () => {
    await waitForPostgres()
    const admin = await createAdminClient()
    const url = new URL(process.env.POSTGRESQL_URL!)
    url.pathname = '/' + database
    connectionString = url.href
    first = new Client({ connectionString: url.href })
    second = new Client({ connectionString: url.href })
    let created = false
    const close = async () => {
      try {
        await Promise.all([first.end(), second.end()])

        if (created) await admin.query(`drop database "${database}"`)
      } finally {
        await admin.end()
      }
    }

    try {
      await admin.query(`create database "${database}"`)
      created = true

      await connectIsolated(first, database)
      await connectIsolated(second, database)
    } catch (error) {
      await close()
      throw error
    }

    return close
  })

  afterEach(async () => {
    await first.query('drop schema if exists _stratom_history cascade')
  })

  return {
    database,
    url: () => connectionString,
    first: () => first,
    second: () => second,
  }
}
