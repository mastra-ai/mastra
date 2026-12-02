---
'@mastra/pg': patch
---

Fixed `@mastra/pg` silently losing default indexes when the configured `schemaName` is long enough to push a generated index name past PostgreSQL's 63-byte identifier limit.

Index names are built as `<schemaNamePrefix><baseName>`, and nothing checked the resulting length. Once the generated prefix reaches 18 bytes, the scores index (`mastra_scores_trace_id_span_id_created_at_idx`) exceeded 63 bytes (a 17-byte prefix plus the separator and 45-byte base name is exactly 63, which is still valid); `CREATE INDEX` then failed, but the domain's default-index loop only logged the failure and continued, so the index was quietly missing. Exporting the schema threw instead: `exportSchemas()` calls `generateIndexSQL()`, which rejects the oversized name with `Invalid index name`. The cutoff is on the generated prefix rather than the raw `schemaName`: it is normally equal to the schema name, but a digit-leading schema gains an extra leading `_`, so a 17-byte digit-leading schema already overflows.

Generated default index names that would exceed 63 UTF-8 bytes are now normalized the same deterministic way the storage v2 workflow indexes already are: hash-truncated to the 63-byte limit. Index names that already fit are left byte-for-byte identical, including mixed case, so existing deployed schemas are unaffected.

`WorkflowDefinitionsPG` also exported less than it created: `init()` built `idx_workflow_definitions_status` while its `getExportDDL()` emitted only table DDL, for every schema length. Both paths now use one normalized definition source, so `exportSchemas()` output includes that index — a change to the exported schema surface, not only to long schema names. Custom index names are still validated and rejected when oversized — no change to that policy.

Fixes #31238.
