# Catalog observation stages

Catalog observation turns a scoped `CatalogRequest` into a `CatalogSnapshot` for
migration planning and execution. Each dialect owns its observation stages
and decodes native evidence according to its own catalog rules.

Snapshots preserve the distinction between evidence and missing knowledge. A
`CatalogFact` says `present`, `absent`, or carries a no-evidence state. A set reports
`complete`, `partial`, or a no-evidence state through `CatalogCoverage`. A
`CatalogCapability` reports supported fidelity, unsupported behavior with a reason, or
unavailability. Missing query rows alone never prove absence. See the
[catalog types](../src/dialects/catalog.ts) and the [dialect catalog contract](dialects.md#catalog-observation).

## PostgreSQL

The PostgreSQL [catalog module](../src/dialects/postgres/catalog.ts) exposes
`postgresCatalog.introspectCatalog(executor, request)`. Its implementation,
`introspectCatalog()`, runs these stages on one session.

1. **Resolve the request.** `readCatalogContext()` reads the server version,
   `current_database()`, and `current_schema()` and resolves canonical identities.
   `resolveCatalogScope()` selects schemas and builds the relation membership
   predicate. Below PostgreSQL 12, `versionLimitedCatalog()` returns unavailable
   evidence without reading the scoped catalog.
2. **Acquire native evidence.** `createCatalogQueries()` builds scoped queries for
   namespaces, relations, columns, constraints, indexes, opaque objects, and name
   reservations. `readRawCatalogEvidence()` runs them in that order. Sources include
   `pg_class`, `pg_attribute`, `pg_constraint`, and `pg_index`.
3. **Check for concurrent changes.** Within `readCatalogEvidence()`,
   `verifyCatalogObservations()` repeats the namespace, member, and reservation
   queries and compares the observations in scope. `assertRelationIdentityUnchanged()`
   then rechecks requested relation identities and object IDs. A difference raises
   a retryable `MigrationError` at stage `introspection` with outcome `unchanged`.
4. **Decode and assemble.** `assemblePostgresCatalog()` uses `decodeCatalogRelations()`
   to attach columns, keys, foreign keys, indexes, and opaque objects to canonical
   relations. Strict decoders such as `rowAt()`, `stringAt()`, and `booleanAt()`
   validate native fields. Constraint and index evidence preserves native definitions
   and distinguishes validity from support for portable semantics. Assembly orders namespaces, relations, and reservations
   deterministically.
5. **Build the snapshot.** `createPostgresSnapshot()` adds version, request,
   writable namespace context, capabilities, coverage, and ordered diagnostics.
   `protectPostgresHistory()` checks history ownership when its namespace is in
   scope and protects reserved storage from application migrations.
   If requested, `observeRenameDependencies()` observes rename targets and inbound
   references separately, without extending migration ownership.

Malformed PostgreSQL context or catalog rows raise `InvariantError` as defects.
Executor failures propagate unchanged through the catalog module. A failed query
does not establish that a catalog capability is unavailable.

### Invalid index recovery evidence

Index validity and semantic fidelity remain separate facts. Planning records explicitly
invalid supported indexes separately from unknown validity. An unambiguous desired
match produces creation intent without satisfying desired state, independent of physical
policy or grants. The original snapshot remains private lowering evidence for a possible
repair. Opaque, conflicting, unrelated or ambiguous indexes stay guarded. PostgreSQL
lowering checks ordinary table kind, persistence, standalone origin and supported index
semantics before permitting concurrent operations. See
[ADR 0004](adr/0004-concurrent-index-execution.md).

## SQLite

The SQLite [catalog module](../src/dialects/sqlite/catalog.ts) exposes
`sqliteCatalog.introspectCatalog(executor, request)` through `introspectSqliteCatalog()`.
It tracks executor rejections before `readSqliteCatalog()` starts reading metadata.

1. **Resolve the request.** `readCatalogContext()` reads `sqlite_version()`, establishes
   `main` as the writable namespace, and resolves canonical identities. Attached
   database targets and registration defaults outside `main` raise `InvariantError`.
   Malformed version evidence produces unknown coverage. Versions below 3.37.0
   produce unavailable evidence.
2. **Acquire inventory.** `readSqliteInventory()` reads `database_list`, then
   `readTableInventory()` reads `table_list` and `sqlite_schema`. The inventory
   validates database aliases and relation uniqueness and records views, triggers,
   and possible external dependencies.
3. **Acquire table evidence.** `prepareSqliteCatalogEvidence()` checks history
   ownership with `reserveSqliteHistory()`, selects requested tables, and validates
   schema rows. `readTableEvidence()` batches `table_xinfo`, `index_list`,
   `foreign_key_list`, and `index_xinfo` observations. Index lists also cover
   ordinary tables outside the request so their names can be reserved.
4. **Prove table facts.** `proveSqliteTables()` in the
   [table proof module](../src/dialects/sqlite/tableProof.ts) checks observations
   against table and index definitions from `sqlite_schema`. The
   [definition parser](../src/dialects/sqlite/nativeDefinition.ts) extracts evidence
   with `parseSqliteTableDefinition()` and `parseSqliteIndexDefinition()`. The
   [SQL scanner](../src/dialects/sqlite/sqlScan.ts) also supports lightweight token
   checks that do not require a full definition. Table proof preserves
   opaque native objects, records local proof failures, checks for invalid
   foreign-key parents in a single pass, and orders relations by canonical identity.
5. **Check consistency and reserve names.** `collectConsistentNameReservations()`
   calls `assertCatalogUnchanged()` before collecting global reservations. It
   rechecks database aliases, scoped tables, schema rows, and reservation index
   lists. It also rechecks column, index, and foreign-key observations for scoped
   tables without acquisition errors. Row order may change, but duplicate counts
   must agree.
6. **Assemble the snapshot.** `buildSqliteSnapshot()` uses `buildMainCatalogNamespace()`
   to apply external dependency restrictions and report relation coverage. Attached
   or temporary databases can limit management and opaque-object coverage. If a
   scoped table fails proof, the snapshot retains the relation and a diagnostic,
   marks relation coverage partial, and reports unknown name reservation coverage.
   If requested, `observeSqliteRenameDependencies()` observes all of `main` separately
   without extending migration ownership.

SQLite distinguishes a malformed result from a failed query. An inventory
`InvariantError`, a `SqliteTableMetadataError` that escapes table evidence
preparation, or either error during consistency and reservation checks produces
unknown coverage and a diagnostic through `invalidSqliteCatalog()`. This includes
observations that change between reads. Executor rejections propagate unchanged
even when they have one of those error types. Unexpected failures also propagate
unchanged, as required by [ADR 0003](adr/0003-expected-errors-and-defects.md).

## Change-driven boundaries

Keep the dialect contract at `CatalogIntrospector.introspectCatalog()`. Callers
receive a `CatalogSnapshot` with explicit coverage. The exported `postgresCatalog`
and `sqliteCatalog` facets keep their helpers private. Consider separating PostgreSQL
query acquisition if it starts changing independently of row decoding and snapshot
assembly. SQLite's table proof already has its own module for the same reason.
Keep new helpers private unless a consumer needs a stable interface. Avoid mirrored
empty modules or a generic decoder for these different evidence paths.

Any split must retain malformed-metadata behavior, tagged facts/coverage/capabilities,
diagnostics, and expected-error boundaries. It must also preserve canonical relation
identity ([ADR 0001](adr/0001-canonical-relation-identity.md)), structured Migration
Targets ([ADR 0002](adr/0002-structured-migration-plan-targets.md)), stable Migration
Plans and Semantic Profiles, and the defect rules in ADR 0003.
