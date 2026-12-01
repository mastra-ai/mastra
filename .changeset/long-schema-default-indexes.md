---
'@mastra/pg': patch
---

Fixed `@mastra/pg` silently losing default indexes when the configured `schemaName` is long enough to push a generated index name past PostgreSQL's 63-byte identifier limit.

Index names are built as `<schemaNamePrefix><baseName>`, and nothing checked the resulting length. The cutoff depends on the generated prefix, not the schema name alone: an 18-byte prefix is the first that overflows, which a plain 17-byte lowercase `schemaName` reaches (17 plus the separator and the 45-byte scores base `mastra_scores_trace_id_span_id_created_at_idx` is exactly 63 and still valid). A digit-leading `schemaName` gets an extra `_` prepended, so its prefix is one byte longer and 17 bytes is already enough to overflow. Whichever way it is reached, `CREATE INDEX` then failed, but the domain's default-index loop only logged the failure and continued, so the index was quietly missing. Exporting the schema threw instead: `exportSchemas()` calls `generateIndexSQL()`, which rejects the oversized name with `Invalid index name`.

Generated default index names that would exceed 63 UTF-8 bytes are now normalized the same deterministic way the storage v2 workflow indexes already are: hash-truncated to the 63-byte limit. Index names that already fit are left byte-for-byte identical, including mixed case, so existing deployed schemas are unaffected.

`WorkflowDefinitionsPG` also exported less than it created: `init()` built `idx_workflow_definitions_status` while its `getExportDDL()` emitted only table DDL, for every schema length. Both paths now use one normalized definition source, so `exportSchemas()` output includes that index — a change to the exported schema surface, not only to long schema names. Custom index names are still validated and rejected when oversized — no change to that policy.

Fixes #31238.
