# Zod 4 tables

Use `@stratom/orm/zod` to define tables with required strings and booleans for
PostgreSQL or SQLite. This entry is browser-safe. Keep connectors and the root
client on the server. Zod is an optional peer with supported range `^4.6.7`.
Valibot users can continue using the root and schema entries without installing Zod.

## Quick start

With a build of `@stratom/orm` that includes the Zod entry, install the peer
and connector package.

```sh
pnpm add zod@^4.6.7 db0
```

Run this example on Node.js 24 with SQLite.

```ts
import { alias, createDatabase } from '@stratom/orm'
import { column, defineTable } from '@stratom/orm/zod'
import sqlite from 'db0/connectors/node-sqlite'
import { z } from 'zod'

const Users = defineTable(
  'users',
  z.object({
    id: z.string(),
    name: column(z.string().trim().min(1), { name: 'display_name' }),
    enabled: z.boolean(),
  }),
  { primaryKey: 'id', indexes: [{ columns: ['name'], unique: true }] },
)

const db = createDatabase({ connector: sqlite({ name: ':memory:' }), schemas: [Users] })
try {
  await db.migrate().execute()
  await db.insert(Users).values({ id: 'a', name: ' Ada ', enabled: true }).execute()
  await db.update(Users).set({ enabled: false }).where({ id: 'a' }).execute()
  const u = alias(Users, 'u')
  console.log(await db.from(u).where(u.enabled, 'eq', false).select([u.name]).execute())
  // [{ name: 'Ada' }]
  console.log(await db.migrate().plan()) // { steps: [] }
} finally {
  await db.close()
}
```

## Supported definitions

- Pass a plain `z.object(...)` or the field shape directly. `Users.getSchema()`
  returns the typed native Zod object. For an unknown value, `isTableHandle`
  proves it is a registered handle. Its schema is now `unknown` until narrowed
  because the handle may belong to either provider.
- Let `createDatabase` infer the registered tables. For explicit annotations,
  use `Db<typeof schemas>` or `CreateDatabaseConfig<typeof schemas>` with
  `const schemas = [Users] as const`. Both defaults preserve Valibot typing.
- Choose one required string key. Primary keys and indexes use application
  property names. Apply `column(field, options)` last to attach a physical
  `name`, `unique`, `comment` or dialect-specific `physicalType` to that use of
  a field. Proven positive string lengths contribute to storage inference.
  Other string checks run during validation without changing the inferred
  storage family.
- Validation runs on columns. Synchronous field checks and string operations
  such as `.trim()` apply on writes. Updates validate only supplied fields.
  Stratom rejects unknown write keys even when Zod would strip them.
  Object refinements, strict or loose object policies and catchalls are
  rejected because a partial update cannot validate an entire row.
- This initial subset excludes coercion, optional and nullable wrappers,
  defaults, generated columns, general transforms and pipes, async checks,
  references, and other field families. The property `__proto__` is reserved.
- A failed Zod parse produces a `ValidationError` with the table, operation,
  and paths in `issues`. Narrow `error.cause` with `instanceof z.ZodError`
  to inspect native issues. ORM key checks can fail before parsing and have
  no native cause. Unexpected exceptions from application checks propagate.
