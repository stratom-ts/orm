# @stratom/orm

A schema-first TypeScript ORM for PostgreSQL and SQLite. Define tables with
[Valibot](https://valibot.dev/), reconcile the database schema, and run typed queries.
For required string and boolean columns, see the [Zod 4 quick start](docs/zod.md).
Connections use [db0](https://db0.unjs.io/).

## Installation

Stratom is ESM only and requires Node.js >=22.5.
This pre-alpha release is experimental. APIs can change between releases.

```bash
pnpm add @stratom/orm@pre-alpha valibot db0
```

Install the driver for your connector. The PostgreSQL example below uses `pg`:

```bash
pnpm add pg
```

## Quick start

Set `DATABASE_URL` to a PostgreSQL connection URL before you run this example.
It defines a table, applies the schema, inserts a user, and reads users.

```typescript
import { createDatabase, defineTable, column } from '@stratom/orm'
import postgresql from 'db0/connectors/postgresql'
import { boolean, number, pipe, string } from 'valibot'

const User = defineTable(
  'users',
  {
    id: pipe(number(), column({ generation: { kind: 'identity', mode: 'byDefault' } })),
    email: pipe(string(), column({ unique: true })),
    fullName: string(),
    active: pipe(
      boolean(),
      column({ databaseDefault: { kind: 'literal', value: true } }),
    ),
  },
  { primaryKey: 'id' },
)

const db = createDatabase({
  connector: postgresql({ url: process.env.DATABASE_URL! }),
  schemas: [User],
})

await db.migrate().execute()

const user = await db
  .insert(User)
  .values({ email: 'a@b.com', fullName: 'Ada Lovelace' })
  .returning([User.id, User.email])
  .executeTakeFirstOrThrow()

const users = await db
  .from(User)
  .select([User.id, User.email])
  .where(User.active, 'eq', true)
  .execute()

console.log(user, users)
await db.close()
```

See the [documentation](https://github.com/stratom-ts/orm/tree/main/docs#readme) for schema, query, migration, and SQLite guides.
See [CONTRIBUTING.md](CONTRIBUTING.md) for development and test setup.
