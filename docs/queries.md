# Queries

[Documentation](README.md) | [Quick start](../README.md#quick-start)

Examples build on the `db` and `User` from the [quick start](../README.md#quick-start).
Run queries before `db.close()`. For joins and nested results, use the `Post` definition
from [schemas and relations](schemas.md#relations) with the quick-start `User`.
Register both tables with `createDatabase({ connector, schemas: [User, Post] })` before migration.

## Querying

Reads start from `db.from(Table)`; the default execute path is `select *`.

```typescript
// select specific columns with a filter, ordering, and a limit
const rows = await db
  .from(User)
  .select([User.id, User.email])
  .where(User.email, 'eq', 'a@b.com')
  .orderBy(User.fullName, 'asc')
  .limit(10)
  .execute()

// object shorthand for equality filters
const actives = await db.from(User).where({ active: true }).execute()

// a single row (throws if none)
const one = await db.from(User).where(User.id, 'eq', user.id).executeTakeFirstOrThrow()
```

Use `where(column, 'in', values)` to bind a list of application values. Each
value uses the column's parameter mapping. An empty list matches no rows.
SQL NULL keeps its SQL
comparison semantics, so use a separate equality check to match nulls.

```typescript
const users = await db.from(User).where(User.id, 'in', [1, 2]).execute()
```

### Joins and aggregates

Omit `on` from `innerJoin(Table)`, `leftJoin(Table)`, or `rightJoin(Table)` to infer
the predicate from `reference()` metadata. Inference checks direct references in
both directions between the new table and every preceding relation in the query.
Exactly one reference must match. Missing or multiple matches raise `QueryError`
and require an explicit predicate. Inference does not search through other tables.

Aliases created with `alias(Table, name)` retain reference metadata. Predicates
use the actual alias occurrences. A self-reference matches both directions in a
self-join, so supply `on` to choose the direction. An explicit predicate always
bypasses inference. Both forms preserve outer-join nullability and flat results.
SQLite still rejects right joins.

```typescript
import { countAll, eq, sum } from '@stratom/orm'

const withAuthors = await db
  .from(Post)
  .innerJoin(User, eq(Post.authorId, User.id))
  .select([Post.title, User.email])
  .execute()

const stats = await db
  .from(User)
  .select((b) => [User.active, b.as(countAll(), 'total'), b.as(sum(User.id), 'idSum')])
  .groupBy(User.active)
  .having(() => eq(User.active, true))
  .execute()
```

### Nested results

Use `executeNested` to group joined rows into a typed result graph.

```typescript
const users = await db
  .from(User)
  .leftJoin(Post, eq(User.id, Post.authorId))
  .orderBy(User.id)
  .orderBy(Post.id)
  .executeNested({
    key: [User.id],
    select: { id: User.id, email: User.email },
    many: {
      posts: { key: [Post.id], select: { title: Post.title } },
    },
  })
```

Each node selects fields from the table occurrence that owns its key. Use the
table in `from(...)` for the root and the joined alias for an aliased table. A key
must match the primary key or a declared non-null unique key. It can contain
multiple columns. Key columns can be omitted from `select`. The driver must
return key values as strings, numbers, bigints, booleans, or byte arrays. Use
`satisfies NestedProjection` if you store the projection in a variable and want to
keep its inferred result type.

Each `many` field is an array. Each `one` field is an object or `null`. A left
join with no match gives an empty array or `null`. A joined row can exist even if
all of its selected fields are null. For each parent and relation field,
`executeNested` emits a child once per key. It raises `QueryError` if a `one`
field matches multiple distinct keys.

The query runs one SQL statement. Sibling collections can multiply the rows it
reads before they are grouped. Parent and child order follow the first occurrence
in the SQL rows. Use `orderBy` to control that order. `executeNested` accepts
filters and inner or left joins. It requires its own projection and rejects
right joins, grouping, and row pagination such as `limit` and `after`.

### Inserting, updating, deleting

```typescript
import { excluded } from '@stratom/orm'

// bulk insert (returns all inserted rows by default)
await db
  .insert(User)
  .values([
    { email: 'a@b.com', fullName: 'A' },
    { email: 'c@d.com', fullName: 'C' },
  ])
  .execute()

// PostgreSQL and SQLite upsert using an authored candidate key
await db
  .insert(User)
  .values({ email: 'a@b.com', fullName: 'Updated' })
  .onConflict([User.email])
  .doUpdate({ fullName: excluded(User.fullName) })
  .returning([User.id, User.fullName])
  .execute()

// Ignore a conflicting row
await db
  .insert(User)
  .values({ email: 'a@b.com', fullName: 'Unchanged' })
  .onConflict([User.email])
  .doNothing()
  .execute()

// update requires where(...) or .all()
await db.update(User).set({ fullName: 'Ada L.' }).where(User.id, 'eq', user.id).execute()

// delete returns the deleted rows by default
const deleted = await db
  .delete(User)
  .where(User.id, 'eq', user.id)
  .returning([User.id])
  .execute()

// Report the native affected-row count for insert, update, delete, or upsert
const result = await db
  .update(User)
  .set({ fullName: 'Ada L.' })
  .where(User.id, 'eq', user.id)
  .returningNone()
  .execute() // { rowCount: 1 }, or { rowCount: 0 } when no row matches
```

`onConflict(...)` accepts only an exact authored candidate key: the primary key, a
`unique: true` column, or a unique table index. Composite keys must use the authored
column order. `doUpdate(...)` follows the normal update writable-column rules. Its
values can be validated literals or `excluded(Table.column)` references to insertable
columns on the same table handle. Bulk values and all returning and first-row terminals
remain available after choosing `doNothing()` or `doUpdate(...)`.

Initial upsert support does not accept constraint or index names, partial predicates,
expression indexes, an update `WHERE` clause, arbitrary SQL expressions, MySQL replace,
or SQL `MERGE`.

### Raw SQL execution

Use the scoped `db.sql` tag for SQL, including with `schemas: []`. It starts
execution immediately and returns `Promise<unknown[]>`, with provider values and
no table-specific decoding. Each ordinary interpolation binds a driver-ready
value using the selected dialect's placeholders.

```typescript
import { array, number, object, parse } from 'valibot'

const rows = await db.sql`select 1 as value`
const validated = parse(array(object({ value: number() })), rows)

const email = 'ada@example.com'
const users = await db.sql`select "id" from "users" where "email" = ${email}`

// Quote each identifier part, including embedded quotes and literal dots.
const relation = db.sql.id('public', 'users')
const filter = db.sql.fragment`"email" = ${email}`
await db.sql`select * from ${relation} where ${filter}`
const query = db.sql.fragment`select * from ${relation} where ${filter}`
await db.execute(query)
const nativeRows = await db.execute(db.from(User).compile())

await db.transaction(async (trx) => {
  await trx.sql`update "users" set "email" = ${email} where "id" = ${user.id}`
})
```

Fragments compose without execution; their parameters are numbered in final SQL
order. Use `db.sql.id(...parts)` for dynamic identifiers. Strings interpolated
without this helper always bind as values. Braces are literal SQL; db0's raw brace
interpolation is not supported. The tag uses Stratom's operation session rather
than db0's SQL tag, preserving session guards, FIFO ordering, transaction ownership,
and close draining. Use managed transactions for transaction and savepoint control.

`execute()` rejects plain `{ sql, params }` objects at both the type and runtime
boundaries. Builder `compile()` output retains its session guard and mapped
parameters without mapping them again. The explicit `db.sql.unsafe(text)` escape
hatch creates an executable fragment from trusted SQL text. It does not bind or
escape that text; never concatenate untrusted input into it.

SQL template values need driver-ready representations. For SQLite, encode booleans,
dates, and JSON explicitly when needed:

```typescript
await sqliteDb.sql`insert into "events" ("active", "stamp", "payload")
  values (${active ? 1 : 0}, ${stamp.toISOString()}, ${JSON.stringify(payload)})`
```

Validate `unknown[]` results in caller code when needed. Validation failures occur
outside Stratom's execution boundary. Inside transactions, use `trx.sql` or
`trx.execute` with the callback's scoped client.

Writes without returned rows produce `[]` with the built-in providers. Use write
builders for affected-row counts. SQL templates do not apply schema validation,
write-builder full-table checks, or Migration Plan destructive-change policy.

### Atomic numeric updates

Use `add` in an update patch to allocate a project-local number atomically:

```ts
import { add } from '@stratom/orm'

await db.transaction(async (tx) => {
  const project = await tx
    .update(Project)
    .set({ nextIssueNumber: add(Project.nextIssueNumber, 1) })
    .where({ workspaceId, id: projectId })
    .returning([Project.nextIssueNumber])
    .executeTakeFirstOrThrow()
  const issueNumber = project.nextIssueNumber - 1
  await tx.insert(Issue).values({ projectId, issueNumber, title }).execute()
  await tx.insert(History).values({ projectId, issueNumber, event: 'created' }).execute()
})
```

RETURNING reports the updated value: incrementing 1 returns 2, so the allocated
number is 1. A later transaction failure rolls back all three writes. Callers own
bounded whole-transaction retries for recognized database contention failures.

`add(column, delta)` accepts finite JavaScript numbers, including negative deltas.
The source must belong to the exact updated handle. Nullable sources propagate
SQL null and require nullable targets. Integer targets require integer sources
and deltas. Floating-point targets accept fractional deltas. Both columns must
use native numeric storage and standard dialect mappings. Column hooks and client
mapping overrides disqualify participating columns. Bigint, nested arithmetic,
and arithmetic in inserts, upserts, predicates, or SELECT are unsupported.

Literal assignments retain schema validation. Computed results rely on database
constraints, not arbitrary Valibot refinements or transforms. The library does not
read a row to validate a computed result. Existing numeric mapping checks still
apply, without a new precision or overflow guarantee across dialects.

## Typed subqueries

Use `scalar(query)`, `inQuery(column, query)`, and `exists(query)` as imports or
expression-builder methods. Subqueries are reusable select builders; compiled SQL
snapshots are not accepted. Compilation executes no SQL.

```typescript
import { alias, exists, inQuery, outer, scalar } from '@stratom/orm'

const titles = db
  .from(Posts)
  .select([Posts.title])
  .where((b) => b.eq(Posts.userId, b.outer(Users.id)))
  .orderBy(Posts.id, 'desc')
  .limit(1)

const rows = await db
  .from(Users)
  .select((b) => [Users.id, b.as(b.scalar(titles), 'latestTitle')])
  .execute()
// { id: number; latestTitle: string | null }[]

const ids = db.from(Posts).select([Posts.userId])
await db
  .from(Users)
  .where((b) => b.inQuery(Users.id, ids))
  .execute()
await db
  .from(Users)
  .where((b) => b.not(b.exists(titles)))
  .execute()

const employee = alias(Users, 'employee')
const manager = alias(Users, 'manager')
const managers = db
  .from(manager)
  .where((b) => b.eq(manager.id, b.outer(employee.managerId)))
await db.from(employee).where(exists(managers)).execute()
```

Scalar projections retain the selected column's value type and result mapping,
with `null` added for an empty result. An empty scalar result bypasses non-null
column conversions. Supported built-in aggregate and function outputs retain their
inferred result types and adapters through scalar comparisons and IN operands.
Untyped expressions retain `unknown` without an inferred conversion.
Column aliases and scalar aliases retain their literal output names.

Scalar and IN queries must project exactly one value. Known invalid tuples fail
type checking. Dynamic arrays are accepted and validated after wildcard expansion
at compilation. Chained selections count every projected value, including repeated
output names. EXISTS has no single-value restriction. Scalar comparisons work on
either side, including scalar versus literal and scalar versus scalar. The new
forms require compatible declared types after removing nullability and perform no
implicit coercion. Existing literal `null` equality and inequality still mean
`IS NULL` and `IS NOT NULL`.

Ordinary references resolve within their own query. Use `outer(column)` explicitly
for correlation; lookup starts at the nearest enclosing scope. Aliases identify
distinct occurrences of a registered table. Reuse the same alias handle when
referencing an occurrence. Unavailable or ambiguous references, duplicate aliases,
and references to relations unavailable at a JOIN ON position fail before execution.

Subquery predicates work in WHERE, HAVING, JOIN ON, and UPDATE/DELETE filters.
Subqueries in FROM, insert values, update assignments, or RETURNING expressions,
lateral joins, and implicit correlation are not supported. SELECT CTEs are
described below. CTE-consuming write statements remain unsupported.
No relationship inference or nested result objects are added.

Both builders must belong to the same client scope. Separate clients, root versus
transaction clients, distinct transactions, and parent versus nested transactions
cannot be mixed, even when they share a connector or dialect. Execute through the
outer builder; it retains transaction and client lifecycle checks. Use a query
factory to reuse a definition across scopes:

```typescript
const postUserIds = (scope: typeof db) => scope.from(Posts).select([Posts.userId])

await db.transaction(async (trx) => {
  const ids = postUserIds(trx)
  await trx
    .from(Users)
    .where((b) => b.inQuery(Users.id, ids))
    .execute()
})
```

Both dialects preserve SQL three-valued logic for comparisons, IN and NOT IN,
including NULL-containing inner results. Zero scalar rows produce NULL. PostgreSQL
rejects multiple scalar rows; SQLite uses the first row. No implicit limit or
portable cardinality check is inserted. Use explicit ordering and `.limit(1)` when
one deterministic row is required.

See [SQL set operations](set-operations.md) for typed UNION, UNION ALL, INTERSECT, and EXCEPT queries.

### SELECT common table expressions

Use `db.cte(name, selectQuery)` to name a SELECT result. Output names become typed
column references. Selected column aliases become CTE column names. Wildcards are
expanded; duplicate output names are rejected, and computed outputs need aliases.

```ts
const activeUsers = db.cte(
  'active_users',
  db
    .from(Users)
    .select([Users.id, Users.name])
    .where((b) => b.eq(Users.active, true)),
)
const names = db.cte('names', db.from(activeUsers).select([activeUsers.name]))
const rows = await db.with(names).from(names).execute()
```

Attachment is explicit. `db.from(activeUsers)` can author a dependent definition,
but a consuming statement must attach its CTE with `db.with(...)`. Transitive
dependencies, including joins and scalar/IN/EXISTS subqueries, are included once
in dependency order. `alias(handle, name)` supports multiple CTE occurrences.
CTE handles are read sources, separate from registered physical tables. Joins to
CTEs need explicit ON predicates. Use flat SELECT results: `executeNested` needs
physical table identity metadata.

For recursion, supply an initial SELECT and a callback that receives typed `self`:

```ts
const team = db.cte(
  'team',
  db
    .from(Employees)
    .select([Employees.id, Employees.name])
    .where((b) => b.eq(Employees.id, 42)),
  (self) =>
    db
      .from(Employees)
      .innerJoin(self, (b) => b.eq(Employees.managerId, self.id))
      .select([Employees.id, Employees.name]),
  { union: 'all' },
)
const people = await db.with(team).from(team).execute()
```

The optional fourth argument is `{ union?: 'all' | 'distinct' }`. The default
emits `UNION ALL`; `'distinct'` emits `UNION`. Branch outputs must have identical
names and positional order, compatible non-null value types, and proven compatible
storage and result mappings. A nullable output in either branch makes the final
column nullable. Recursive `self` columns are conservatively nullable, since later
iterations can contain NULL even when the initial projection cannot.

Recursive and compound CTE outputs require built-in result mappings. Custom column
or client result converters are rejected because UNION rows do not retain branch
provenance. Ordinary CTEs preserve custom result converters.

The portable PostgreSQL/SQLite recursive subset permits exactly one direct self
source in the recursive SELECT, with inner joins only. Self cannot escape its
callback definition or occur inside a subquery. Recursive terms cannot use set
operations, nested WITH, ordering, pagination, grouping, or aggregates. Mutual
recursion, materialization hints, SEARCH/CYCLE, and implicit lateral/correlation
are unsupported. Existing explicit `outer(...)` rules still apply to subqueries;
CTE definitions cannot correlate to a consumer.

Callers must ensure recursion terminates. `UNION` removes duplicate complete rows;
it does not prevent cycles when projected values such as depth keep changing.

Definitions, dependencies, aliases, and consumers must share the same client or
transaction owner. Root, separate transaction, and nested transaction scopes cannot
be mixed. Execution retains closed-client, expired-transaction, and underlying
physical-source session guards. CTE definitions and consumers are SELECT-only,
including indirect subquery consumers in writes. Ordinary table CRUD remains
available separately. CTE names must be nonempty, contain no NUL, fit 63 UTF-8
bytes, and be unique ignoring ASCII case within the statement.

## Built-in expression results

Built-in helpers infer the result of an aliased computed selection. The same
result type and runtime conversion follow the value through scalar subqueries,
set operations, and exported CTE columns.

| Helper                           | Typed operands                                     | Result                                                         |
| -------------------------------- | -------------------------------------------------- | -------------------------------------------------------------- |
| `countAll()`, `count(column)`    | None / any column                                  | Nonnegative safe `number`                                      |
| `min(column)`, `max(column)`     | Ordered number, bigint, string, or Date columns    | Source value type, plus `null`                                 |
| `sum(column)`                    | Supported native number or integral bigint columns | Widened `number \| null` or `bigint \| null`                   |
| `lower(column)`, `upper(column)` | String columns                                     | Widened `string`, nullable when the scoped operand is nullable |
| `length(column)`                 | String columns                                     | `number`, nullable when the scoped operand is nullable         |
| `now()`                          | None                                               | `Date`                                                         |
| `dateTrunc(unit, column)`        | Supported native Date columns on PostgreSQL        | `Date`, nullable when the scoped operand is nullable           |

`min` and `max` select a stored value and then decode it. They preserve source
literal types and brands. Their ordering is SQL ordering over stored values,
which can differ from application ordering for custom encodings. String
transforms, sums, and date truncation discard source literals, brands, and bounds.
Bare string-name operands retain an `unknown` result, except for `count`.
Untyped expressions retain `unknown`. Typed `dateTrunc` accepts Date columns,
rather than arbitrary string columns. Its unit remains a database-validated string.

Counts return zero for empty ungrouped input. `min`, `max`, and `sum` return
`null` when no non-null inputs exist. A grouped query with no groups returns no
rows. A scalar subquery conservatively adds `null`, including a scalar count.
String and date transforms also inherit outer-join nullability. SQL NULL bypasses
the result adapters for these computed values.

Count and integer-backed number sums require exact safe-integer results. The ORM
checks native text or bigint values before conversion and rejects unsafe values.
Floating sums use approximate finite JavaScript numbers. They reject non-finite
and unsafe integer-valued results, but do not promise exact decimal arithmetic.
Bigint sums decode integral results exactly. PostgreSQL can widen bigint sums to
`numeric`; SQLite retains signed 64-bit arithmetic and native overflow failures.
Unsupported exact decimal and custom numeric encodings fail during preparation.

Result and parameter adapters belong to the computed result. Counts do not invoke
source mappings. Supported extrema can reuse source mappings exactly once.
Transformed string, sum, and date operands require supported native storage and
standard mappings. Set operations retain their conservative representation checks
and reject custom result hooks. Comparison compatibility is separate: a widened
count can compare with an ordinary numeric ID.

`now()` decodes SQLite's timezone-free UTC timestamp explicitly. PostgreSQL date
truncation preserves native timestamp and session-timezone semantics. JavaScript
Date precision is milliseconds. SQLite `dateTrunc` remains unsupported. Compiling a literal still applies its parameter encoder. Compilation and capability
checks do not invoke result decoders. Physical
storage and mapping support are checked during query preparation, so an accepted
TypeScript operand can still fail with a `QueryError` for unsupported storage.
