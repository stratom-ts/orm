# Internal storage facts

`src/storage/facts.ts` describes logical storage evidence without validation-library types or native schema references.
The internal `src/schemas/valibot` module traverses native schemas and produces these facts directly.
Extraction does not validate values or execute defaults, fallbacks, transformations, or mapping hooks.
Singleton assertions and finite choices remain distinct even when they describe the same value.
Defaults distinguish absence, a known value (including null), and an unevaluated factory.
Input acceptance, possible undefined output, SQL nullability, and insert omission remain separate facts.

Shared desired-schema registration extracts facts before calling a dialect.
Authored columns carry `facts` instead of `schema`, and authored tables do not expose their native table handles.
The shared lowering boundary restores table-handle associations after dialect storage decisions finish.
PostgreSQL and SQLite use facts for physical inference, desired-schema lowering, value mapping, and database-default compatibility.
Query mapping supplies resolved target `facts` and local `authoredFacts` for reference columns.
Physical overrides do not replace this logical evidence.

Each member's private `storage.ts` owns physical inference, explicit selection and
built-in mapping compatibility. The schema facet, desired-schema lowerer and runtime
value mapper reuse those decisions. PostgreSQL keeps one format-to-storage table,
integer-width ordering and serial normalization there. SQLite shares output-family
selection while keeping physical affinity separate from logical value conversion;
physical number inference proves bounds that runtime conversion checks on values.
Migration generation and database-default rules remain in their existing lowerers and
compatibility modules. The existing direct-lowering validation differences still apply.

The pre-release dialect extension signatures intentionally change:

- `DialectSchema.inferColumnType(facts)` accepts storage facts instead of a native schema.
- `DialectSchema.lowerDesiredSchema()` accepts a fact-based authored graph and returns `StorageDesiredSchema`, without native table handles.
- `DialectValueMappingContext` carries `facts` and optional `authoredFacts`, replacing `schema` and `authoredSchema`.
- The legacy `analyzeSchema`, `SchemaAnalysis`, and analysis constraint-helper exports are removed.

These changes have no compatibility facades or deprecated aliases.
Storage facts support the dialect extension signatures without introducing a public schema-provider registration contract.
Native-purpose helpers remain where schema authoring or validation still needs them.

`singletonValue` retains the original literal when later constraints narrow its finite set.
`inputSingleton` preserves the explicit-type safety check for authored literals.
`jsonShape` describes effective JSON output.
`defaultJsonShape` retains the existing database-default compatibility rule based on the input's array or tuple shape.
These distinctions preserve existing storage policy rather than introduce new inference rules.

Each table privately supplies its write parser. Stratom chooses the writable columns
and their omission rules for each operation. The Valibot parser builds the native
object schema, runs it and returns parsed values or the original validation issues.
Inserts retain concrete application defaults. Updates assign only authored fields
and keep structured assignments out of the parser, including their defaults.

## Table and read-source metadata

The private table registry associates each handle with its ordered application
columns. Table aliases share that information. Each column supplies its local
metadata, fresh storage facts and eager or deferred reference intent. Table
definition, write rules, physical naming, query addressing, value mapping and
migration registration all use this view. A CTE and its aliases expose only
output names for column lookup. They do not become registered physical tables.

A graph resolves each reused deferred declaration once. The provider checks
that the selected field belongs to the registered declaration, including when
a callback returns a raw schema. Graph resolution keeps the target's storage
separate from the local column's omission rules, nullability and mapping hooks.

Valibot still supplies authoring helpers, native schema access, the write parser,
validation issue types and type-level inference. Earlier compatible table handles
without a registered column view use the Valibot adapter. These private runtime
contracts introduce no public provider API.
