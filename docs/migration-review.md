# Reviewing declared schema changes

A review entry pairs a readable artifact with the full
[desired schema snapshot](desired-schema-snapshots.md) for that revision.
The snapshot preserves table definitions, including details that a `create_table`
Migration Plan step leaves to the registered table. The pair answers what the
application declared. It cannot establish what a database applied.

## Checking a sequence

Start a new sequence explicitly. Its first entry has sequence number 1 and null
predecessor checksums. For subsequent revisions, supply every checked-in pair in
order, starting at 1. Treat a missing file or an empty sequence as an error.
Keep the dialect, writable namespace and registration default compatible throughout
the sequence. Redacted defaults prevent reliable comparison even when both
snapshot checksums match.

Preserve the exact UTF-8 text of both files. Store snapshots as compact JSON and
artifacts as two-space indented JSON with LF line endings. Neither file has a BOM
or a trailing newline. Disable automatic formatting and line-ending conversion for
these files. Verification parses each canonical snapshot, rebuilds its artifact
from the declaration and verified predecessor, and checks the complete text,
including the last entry. Each artifact records the current snapshot checksum
and the preceding artifact and snapshot checksums.

The head is the lowercase SHA-256 digest of the last artifact's UTF-8 bytes.
Pin the expected head independently, for example in trusted release metadata,
and check it against the sequence before appending. Without that pin, removing
the last pair or replacing a sequence with another internally consistent one
can go undetected. Unkeyed checksums do not authenticate the author. A digest
read from the same editable files provides no independent evidence.

If two branches append to the same predecessor, choose the accepted sequence,
merge the schema declarations and regenerate the other change from that head.
Renumbering a file cannot repair its predecessor checksums.

## Deployment

Use [live reconciliation](migrations.md) for each target environment. A declared
column removal can still fail a data guard, and a rename may have external
dependencies only the live catalog can reveal. Preview SQL omits bound values,
can expose authored literals and depends on runtime preconditions. Keep it out
of review files.

Executable files would require a separate design for verifying the target,
checking drift under coordination, enforcing ownership and destructive grants,
and validating the Semantic Profile and the whole lowered program before writes.
It would also need to preserve transaction boundaries, explicit consent for
partial application, acknowledged outcomes and final convergence. Retry through
fresh observation and planning as described in
[concurrent index recovery](concurrent-indexes.md). A record of which files a
database applied would have a separate purpose from an audit of execution attempts.
