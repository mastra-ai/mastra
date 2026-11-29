---
'@mastra/pg': patch
---

Fixed newly created PostgreSQL resource metadata being stored as a JSON string scalar instead of a JSONB object.

`saveResource`, and `updateResource` when the resource does not exist yet, passed already-serialized metadata into the shared insert, which serialized it a second time. The double-encoded value hid metadata from PostgreSQL's `->>` and `@>` operators. New rows now store metadata as a real JSONB object. Existing rows are not migrated.
