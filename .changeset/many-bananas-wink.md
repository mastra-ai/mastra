---
'@mastra/pg': patch
---

Fixed PgVector metadata filters so values are matched by their JSON type.

Filtering on `false`, `true`, `0` or `1` no longer also matches the strings `"false"`, `"true"`, `"0"` or `"1"` (and vice versa) for `$eq`, `$ne`, `$in` and `$nin`. An explicit `null` filter now matches only keys explicitly set to `null` instead of also matching missing keys. Numbers are compared by value, so a stored `1.0` matches a filter of `1`, and array/object comparisons are exact deep-JSONB matches. Large `$in`/`$nin` lists are bound as a single array parameter instead of one parameter per operand, so they no longer hit Postgres' bind-parameter limit. The same correct behaviour applies to queries as well as `updateVector`, `deleteVectors` and `upsert` with a `deleteFilter`.
