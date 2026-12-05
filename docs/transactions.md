# Transactions and PostgreSQL cursors

[Documentation](README.md) | [Quick start](../README.md#quick-start)

See the [quick start](../README.md#quick-start) for `db` and `User`, and [schemas and relations](schemas.md#relations) for references.

## Transactions

The callback commits on success and rolls back on throw; nested calls use
savepoints.

```typescript
await db.transaction(async (trx) => {
  const u = await trx
    .insert(User)
    .values({ email: 'e@f.com', fullName: 'Grace' })
    .executeTakeFirstOrThrow()
  await trx
    .insert(Post)
    .values({ id: crypto.randomUUID(), authorId: u.id, title: 'Hello' })
    .execute()
})
```

## PostgreSQL row streams

Use `.stream()` to read a SELECT as individual rows without buffering its full
result. Root-client streams own a private read-only transaction and a pinned
session. The iterator opens on its first read and supports one traversal.

```ts
for await (const user of db.from(User).orderBy(User.id).stream({ batchSize: 500 })) {
  await processUser(user)
}
```

The default batch size is 100. A batch size must be a positive safe integer.
The library fetches the next batch only after the consumer requests more rows.
Rows have the same projection, value mapping, and inferred type as `.execute()`.
Joins, CTEs, and compound SELECT queries also support `.stream()`.

While a root stream owns the session, other root operations, including another
stream, reject with `QueryError`. Finish the stream or call its iterator's
`return()` before starting another root operation. To read and write in the same
transaction, use the transaction client:

```ts
await db.transaction(async (tx) => {
  for await (const user of tx.from(User).orderBy(User.id).stream()) {
    await processUser(user, tx)
  }
})
```

Transaction-client streams inherit their transaction's mode and scope. They close
their cursor on exhaustion or early exit, while the caller controls the transaction.
Other queries on that transaction can run between row reads. Buffered rows cannot
be read after their transaction or savepoint scope ends.

A root stream closes its cursor and commits its read-only transaction on exhaustion
or early return. Stream failures roll back that transaction. An exception in a loop
body reaches the iterator as an early return, so the stream cannot inspect that
exception. Both forms accept `signal: AbortSignal`. Cancellation during physical
SQL invalidates the owning transaction and discards its session.

`db.close()` stops active root streams, drains their physical calls, rolls back
their private transactions, and releases their sessions before provider shutdown.
It does not wait for abandoned consumers to resume. An abandoned root iterator
otherwise retains its session until it is returned, aborted, or the database closes.

Streaming requires PostgreSQL cursor support and a pinned session provider. SQLite
streams reject with `QueryError`, with no materialized fallback. Raw SQL and write
builders do not expose `.stream()`. Memory bounds cover library batches, not rows
retained by callers or PostgreSQL query-plan memory.

## PostgreSQL batch reads

Use an active transaction client to read a SELECT in bounded batches. The default
batch size is 100. Each iterator is lazy and single-use. Other transaction queries
can run between batches. A break, error, or transaction exit closes the cursor.

```ts
await db.transaction(async (tx) => {
  for await (const users of tx.from(User).orderBy(User.id).batches({ batchSize: 500 })) {
    await processBatch(users)
  }
})

const result = await db.transaction((tx) =>
  tx
    .from(User)
    .orderBy(User.id)
    .withCursor(async (cursor) => {
      while (true) {
        const users = await cursor.fetch(100)
        if (users.length === 0) break
        await processBatch(users)
      }
      return 'complete'
    }),
)
```

`withCursor` returns the callback result after cleanup. `fetch(count)` requires a
positive safe integer; empty arrays indicate exhaustion. `close()` releases early
and is idempotent. Handles cannot be used after the callback or transaction scope
ends. Child transaction cursors end before their savepoint is released.

Both terminals accept an optional `signal: AbortSignal`; `batches` also accepts
`batchSize`. Cancellation during SQL discards the session and invalidates the
transaction. Root clients, SQLite, raw SQL and write builders do not support these
terminals. Memory bounds apply to library batches, not arrays retained by callers
or PostgreSQL query-plan memory. Queries must use a pinned PostgreSQL session.

## Serializable read/diff/write workflows

Use a root transaction option when history must record the actual stored predecessor:

```ts
await db.transaction(
  async (tx) => {
    await requireProject(tx, userId, workspaceId, projectId)
    const before = await tx
      .from(Issues)
      .where({ workspaceId, projectId, number })
      .executeTakeFirstOrThrow()
    const changes = changesFor(before, { ...before, ...patch })
    if (!changes.length) return before

    const after = await tx
      .update(Issues)
      .set({ ...patch, updatedAt: new Date() })
      .where({ id: before.id, workspaceId, projectId })
      .executeTakeFirstOrThrow()
    await recordActivity(tx, before.id, changes)
    return after
  },
  { isolationLevel: 'serializable' },
)
```

The option applies before the callback, including its authorization queries. Queries
retain ordinary predicates, result mapping, missing-row behavior, and scope checks.
An unchanged save issues no data UPDATE, writes no history, preserves `updatedAt`,
and fires no UPDATE trigger. A later history failure rolls back the edit.

PostgreSQL emits `BEGIN ISOLATION LEVEL SERIALIZABLE`. Its snapshot and predicate
dependency tracking permit a committed result only when the transactions have a
serial order. SELECT does not acquire a row write lock. Concurrent updates acquire
row locks when they execute. Predicate tracking can cover rows, pages, or relations,
so unrelated edits can also conflict. An overlapping stale editor can fail with
SQLSTATE `40001` instead of waiting and then reading a newer predecessor. All related
read/diff/write workflows must use this protocol for the stated history guarantee.
See [PostgreSQL transaction isolation](https://www.postgresql.org/docs/current/transaction-iso.html).

For SQLite, pass `{ behavior: 'immediate' }` as the second argument instead:

```ts
await sqliteDb.transaction(
  async (tx) => {
    // Run the same authorization/read/diff/update/history workflow above.
  },
  { behavior: 'immediate' },
)
```

SQLite emits `BEGIN IMMEDIATE`, acquiring database write ownership before any read.
It serializes writers at database granularity, including edits to unrelated rows.
Another connection can fail with `SQLITE_BUSY` or `SQLITE_LOCKED` at acquisition or
commit, depending on native busy policy, journal mode, and active readers. A plain
SQLite SELECT alone provides no equivalent write ownership. See
[SQLite transactions](https://www.sqlite.org/lang_transaction.html).

Successful competing edits chain history from the stored predecessor. Contention
can reject an entire attempt. Recognized contention errors expose `kind: 'transient'`
and `retryable: true`. Stratom does not retry automatically. Callers must decide
whether to retry the whole transaction after a known rollback. Do not blindly replay
an unknown commit outcome. Commit, rollback, and failed transaction cleanup release
ownership through the existing pinned-session lifecycle.

PostgreSQL accepts only `isolationLevel: 'serializable'`. SQLite accepts only
`behavior: 'immediate'`. Each dialect rejects the other option with `QueryError`.
The options cannot be combined. Omitting options preserves default transaction behavior.
Explicit options on nested transactions fail with
`QueryError`, even when they match the root. Nested calls without options inherit
the root transaction and use savepoints. Unsupported options and dialect capabilities
fail explicitly. This API does not detect edits based on stale form data.
