# Errors

[Documentation](README.md) | [Quick start](../README.md#quick-start)

| Origin                        | Tags                                                                                  | Who acts                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Caller input or configuration | `SchemaError`, `ValidationError`, `StorageCodecError`, `QueryError`, `MigrationError` | Change the input, query, or migration configuration.                      |
| Database, driver, or db0      | `DriverError`                                                                         | Handle `kind` and `retryable`, or report the dependency failure upstream. |
| Stratom bug                   | `InvariantError` or an unwrapped exception                                            | Report the defect to Stratom.                                             |

Catch values are `unknown`. Use `isErrorTag` to narrow one tag, or `isStratomError`
to inspect the full union. Both guards work when two copies of Stratom are loaded.
These examples use the live `db` and `User` from the [quick start](../README.md#quick-start), before `db.close()`:

```typescript
import { isErrorTag } from '@stratom/orm'
import { flatten, getDotPath } from 'valibot'

// A missing row can become a 404 without confusing it with another query failure.
const user = await db.from(User).where(User.id, 'eq', -1).executeTakeFirst()
if (user === undefined) console.log('User not found')

// A unique constraint rejected an insert: handle the conflict by kind.
try {
  await db.insert(User).values({ email: 'a@b.com', fullName: 'Another user' }).execute()
} catch (error: unknown) {
  if (isErrorTag(error, 'DriverError') && error.kind === 'uniqueViolation') {
    console.log('Email is already in use', error.constraint)
  } else throw error
}

// Transience is a recovery hint. Decide whether replay is safe before retrying.
try {
  await db.from(User).execute()
} catch (error: unknown) {
  if (isErrorTag(error, 'DriverError') && error.retryable) {
    console.log('Potentially transient failure; check replay safety', error.code)
  } else throw error
}

// Row validation runs when values(...) is called, before execute().
try {
  const payload = JSON.parse('{"email": 7, "fullName": "Ada"}')
  await db.insert(User).values(payload).execute()
} catch (error: unknown) {
  if (isErrorTag(error, 'ValidationError')) {
    console.log(error.operation, error.table, flatten(error.issues))
    console.log(error.issues.map((issue) => getDotPath(issue)))
  } else throw error
}

// A blocked migration describes where it stopped and why.
try {
  await db.migrate().execute()
} catch (error: unknown) {
  if (isErrorTag(error, 'MigrationError')) {
    console.log(
      error.stage,
      error.capabilityIssues?.map((issue) => issue.code),
    )
  } else throw error
}
```

`db.update(User).set(...)` also validates literal values synchronously. Deferred
update expressions can fail validation when the query executes. Query execution can
throw `QueryError` for invalid query use or a missing required row, and `DriverError`
for SQL rejected below Stratom. Migration planning and execution use `MigrationError`
for expected planning, lowering, and execution failures. Invalid authored schemas and
registration inputs can raise `SchemaError` from `plan()`, `dryRun()`, and `execute()`.
During migration execution, a defect that needs stage and
database outcome context is a `MigrationError` with `defect: true`; its `cause`
retains the original thrown value and stack. Planning and previews preserve defects
unchanged when cleanup succeeds. If cleanup also fails, previews report the original
cause and ordered cleanup failures in a structured migration error. Recognized query and
driver failures retain their tags and expose cleanup evidence directly.

`DriverError.retryable` describes a potentially transient failure, not permission to replay
a write. An INSERT or COMMIT can succeed before its response is lost. Callers must use
idempotency or transaction recovery to decide whether retry is safe. Retry a transaction
as a whole when its failure requires that recovery. Migration outcomes of `unknown` remain
non-retryable. Error JSON retains native fields, cause chains, cleanup evidence, and stacks.

For a caller error report, include the tag, operation, relevant inputs, and the
structured fields such as `ValidationError.issues` or `MigrationError.stage`,
`outcome`, and `capabilityIssues`. For a dependency failure, include
`DriverError.dialect`, `kind`, `retryable`, `code`, `sql`, and the native `cause` and
its original stack. For a suspected Stratom bug, include the stack, reproduction,
and any `InvariantError` message or `MigrationError` defect `cause`. Inspect SQL
before sharing it: bound values are separate, but SQL text can contain authored
literals or sensitive identifiers.
