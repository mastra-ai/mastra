---
'@mastra/core': patch
---

Importer flushes now carry the full sequence item and the sequence's declaration. A `sequenceItem` takes `title`, `body`, `links`, `properties`, `type`, `externalParentId` (renamed from `threadExternalId`), and on a position sequence `position`, `after` or `before`; `occurredAt` and `body` are optional. A `declare` or `upsert` item can make its page a sequence with `sequence: { orderBy, itemSchema }`, where `itemSchema` names a property schema from Knowledge config. The host checks the shape of these fields and the schema name's form; the store checks content, limits and properties when the item is applied.

`canonicalJson` and `knowledgeImporterFlushDigest` no longer overflow the stack on deeply nested values, so sequence item properties of any depth the store keeps get a flush digest. A cycle is refused with a `TypeError`.
