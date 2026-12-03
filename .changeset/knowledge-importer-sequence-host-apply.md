---
'@mastra/core': patch
---

Knowledge importers can now write sequence pages through the local host. A page an importer declares with `sequence` becomes a sequence page in the same flush, and `ctx.items.sequenceItem(sequence, item)` and `ctx.items.removeSequenceItem(sequence, externalId)` write and delete its items in bulk. The local host advertises `capabilities.sequences` when its store has sequence storage.

Each bad item is refused alone and the rest of the flush still commits: an item for a page that is no sequence or is no longer live (including a merged-away page), an `agent:` or `page:` item ID, a missing parent, or an item that fails its schema. A declaration that changes a sequence's order is refused and the sequence stays as it was. A flush receipt counts sequence items under `receipt.items` and a run receipt under `receipt.counts.items`, each with `created`, `updated`, `unchanged`, `removed` and `refused`; a sequence item's refusal names its `externalId`.

A declaration's `itemSchema` must name a property schema Knowledge has (config `propertySchemas`, then the store's `getSchemas()`); an unknown name refuses the declaration as `invalid`, and a sequence already marked keeps its earlier schema. The host resolves each name once per flush and checks items against it. When a sequence names a schema Knowledge no longer has, its item upserts are refused with the new reason `schema-missing` while removals still apply. `KnowledgeImportRefusalReason` gains `schema-missing`, so importer code that switches on it exhaustively needs a case for it.

On a host without sequences, `sequenceItem` and `removeSequenceItem` throw `KnowledgeImporterHostConflictError` (`unsupported`) before buffering anything.
