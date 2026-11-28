---
'@mastra/pg': patch
---

Fixed PgVector metadata filters so values are matched by their JSON type.

Filtering on `false`, `true`, `0` or `1` no longer also matches the strings `"false"`, `"true"`, `"0"` or `"1"` (and vice versa) for `$eq`, `$ne`, `$in` and `$nin`. An explicit `null` filter now matches only keys explicitly set to `null` instead of also matching missing keys. Numbers are compared by value, so a stored `1.0` matches a filter of `1`, and arrays are compared as whole JSONB values instead of having their elements collapsed into text. `$ne` and `$nin` still keep every present value of a different type (a filter of `false` does not drop the string `"false"`), and `$nin: []` matches every present non-null value.

The filters keep the `metadata->>'field'`/`#>>` text extraction behind a `jsonb_typeof` guard, so an existing B-tree metadata index is still used for string and boolean equality. Mixed `$in`/`$nin` lists bind a bounded number of array parameters (one `text[]` for strings and one `jsonb[]` for the rest) instead of one parameter per operand, so large lists no longer hit Postgres' bind-parameter limit.

Non-empty object operands are still rejected by the public filter types — only the empty object `{}` is accepted — so object operands are not part of the supported surface. The same type-aware behaviour applies to `query` as well as `updateVector`, `deleteVectors` and `upsert` with a `deleteFilter`.
