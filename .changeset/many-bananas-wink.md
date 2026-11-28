---
'@mastra/pg': patch
---

Fixed PgVector metadata filters so values are matched by their JSON type.

Filtering on `false`, `true`, `0` or `1` no longer also matches the strings `"false"`, `"true"`, `"0"` or `"1"` (and vice versa) for `$eq`, `$ne`, `$in` and `$nin`. An explicit `null` filter now matches only keys explicitly set to `null` instead of also matching missing keys. Array and object comparisons are now exact deep-JSONB matches, and the same correct behaviour applies to queries as well as `updateVector`, `deleteVectors` and `upsert` with a `deleteFilter`.
