# Schemas and relations

[Documentation](README.md) | [Quick start](../README.md#quick-start)

## Shared schemas in browser code

Use `@stratom/orm/schema` in modules shared by the browser and server. This entry
exports table and column authoring helpers, reference helpers (including lazy
references), schema utilities, authoring types, and `SchemaError`. It has no Node
runtime dependencies. Keep database connections, queries, and migrations in server
modules that import `@stratom/orm`.

```typescript
// shared-schema.ts
import { defineTable } from '@stratom/orm/schema'
import { object, pick, string } from 'valibot'

export const userSchema = object({ id: string(), name: string() })
export const formSchema = pick(userSchema, ['name'])
export const Users = defineTable('users', userSchema, { primaryKey: 'id' })
```

Browser code can import `formSchema` from this module. Server code registers `Users`
with `createDatabase` from `@stratom/orm`. Both entries use the same table handles
and authoring implementations. Existing root imports remain supported on the server.
Use `/schema` for the supported browser authoring path, even when the browser consumes
only a derived Valibot validator from the shared module.

## Defining tables

`defineTable(name, columns, options)` builds a table handle from a table name, a
map of Valibot column schemas or a Valibot object schema, and table-level options.
The handle is what you register with `createDatabase` and pass to every query method; it also exposes a typed
column reference per property (`User.email`) for use in `where` / `select` /
`orderBy` / joins.

The server examples in this section and Relations share the imports and `User` below.
The browser module above is separate. The invalid primary-key example intentionally fails type checking.

Pass an existing object schema directly, for example:

```typescript
import { column, defineTable } from '@stratom/orm'
import { maxLength, nullable, number, object, pipe, string } from 'valibot'

const UserSchema = object({ id: number(), email: string() })
const User = defineTable('users', UserSchema, { primaryKey: 'id' })
```

`defineTable` reads the object's `.entries`. Column validation and metadata carry
over. Object-level actions and error messages do not carry over.

```typescript
const Membership = defineTable(
  'memberships',
  {
    orgId: pipe(string(), column({ physicalType: { postgresql: 'uuid' } })),
    userId: pipe(string(), column({ physicalType: { postgresql: 'uuid' } })),
    role: pipe(
      string(),
      column({ databaseDefault: { kind: 'literal', value: 'member' } }),
    ),
  },
  {
    namespace: [{ role: 'schema', spelling: 'public' }],
    primaryKey: ['orgId', 'userId'], // single column or composite
    indexes: [
      { columns: ['userId'] }, // non-unique
      {
        name: 'memberships_org_role_uidx',
        columns: ['orgId', 'role'],
        unique: true,
      },
    ],
  },
)
```

Qualified relations use ordered, role-tagged `namespace` intent. Omitting `namespace`
keeps the relation unresolved during Schema construction; the connector-selected
Dialect member resolves it from the registration default or session context.

`primaryKey` and every index `columns` entry are constrained to the table's own
column names, so a typo is a compile error:

```typescript
defineTable(
  'users',
  { id: pipe(number(), column({ physicalType: { postgresql: 'integer' } })) },
  {
    primaryKey: 'ide', // ✗ Type error: not assignable to 'id'
  },
)
```

> **Reserved column names.** `getSchema` and `getTableMetadata` are methods on
> the table handle and cannot be column names — `defineTable` throws a
> `SchemaError` if one collides. Use `User.getSchema()` for the Valibot schema
> and `User.getTableMetadata()` for table metadata.

See [column types and value mapping](column-types.md) for storage inference, defaults, and mapping rules.

## Relations

`reference(target, key, options?)` marks a column as a foreign key. The target
is another table handle (or its raw schema). Construction retains only the
structured target relation/column identity. Whole-graph lowering resolves the
target first, so the reference inherits that target's selected-adapter physical
type without copying a PostgreSQL type:

```typescript
import { reference } from '@stratom/orm'

const Post = defineTable(
  'posts',
  {
    id: pipe(string(), column({ physicalType: { postgresql: 'uuid' } })),
    authorId: reference(User, 'id', { onDelete: 'cascade' }),
    title: pipe(string(), maxLength(200)),
  },
  { primaryKey: 'id' },
)
```

For circular declarations, pass a local Valibot schema and a deferred target:

```typescript
import type { ReferenceTarget } from '@stratom/orm'

const idColumns = { id: string() }
type IdTarget = ReferenceTarget<typeof idColumns>

const Person = defineTable(
  'people',
  {
    ...idColumns,
    teamId: nullable(reference(string(), (): IdTarget => Team, 'id')),
  },
  { primaryKey: 'id' },
)
const Team = defineTable(
  'teams',
  {
    ...idColumns,
    ownerId: reference(string(), (): IdTarget => Person, 'id'),
  },
  { primaryKey: 'id' },
)
```

`reference(localSchema, () => target, key, options?)` validates values with the
local schema. It retains that schema's input, output, and column options. The
callback supplies the target handle or raw schema during complete-graph lowering.
The target's selected physical type is inherited as with eager references.
The local schema must have a compatible input/output type and storage family.
The callback runs once per graph, including when one declaration is reused.
Its first resolved relation identity stays fixed for that declaration. A later
resolution to another identity fails before planning or execution can use it.
Missing, ambiguous, non-key, or incompatible targets also fail during lowering.
The local schema does not inherit the target's Valibot validators.

TypeScript needs an explicit callback return type for mutually circular
initializers. `ReferenceTarget<typeof idColumns>` supplies a contract independently
of those initializers. It accepts a table handle or raw table schema, permits only
`id`, and rejects a numeric local schema for that string key. The returned target
must expose the declared column schemas. Additional target columns retain their
full inferred types and do not need to appear in the reference contract.

Omitting the type argument leaves `ReferenceTarget` broad and does not check column
names. Without a circular dependency, use an inferred callback such as
`reference(string(), () => Person, 'id')`.

The target must be a single-column primary key or independently unique through
`unique: true` or a one-column unique index. A member of a composite primary key
is not a candidate key by itself. Registered table cycles are supported.

See [application and physical column names](column-names.md) for column names and client naming rules.
