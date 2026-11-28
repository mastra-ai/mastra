---
'@mastra/pg': patch
---

Fixed PgVector metadata filters so values are matched by their JSON type.

For the positive operators `$eq` and `$in`, filtering on `false`, `true`, `0` or `1` no longer also matches the strings `"false"`, `"true"`, `"0"` or `"1"` (and vice versa): the operand and the stored value must have the same JSON type. An explicit `null` filter now matches only keys explicitly set to `null` instead of also matching missing keys.
For the negative operators `$ne` and `$nin`, every present value of a different type is still kept (a filter of `false` does not drop the string `"false"`), while missing and explicitly `null` values are excluded; `$nin: []` matches every present non-null value.
Numbers are compared by value, so a stored `1.0` matches a filter of `1`, and arrays are compared as whole JSONB values instead of having their elements collapsed into text.

The filters keep the `metadata->>'field'`/`#>>` text extraction behind a `jsonb_typeof` guard, so an existing B-tree metadata index is still used for string and boolean equality as well as for `$in`/`$nin` membership: `$in: [false]` compares `metadata->>'field' = ANY($n::text[])` instead of a `jsonb[]` list the index cannot serve. Numbers keep JSONB comparison because their text form is not value-preserving. `$in`/`$nin` lists bind a bounded number of array parameters (one `text[]` per text-comparable type and one `jsonb[]` for the rest) instead of one parameter per operand, so large lists no longer hit Postgres' bind-parameter limit.

Non-empty object operands are still rejected by the public filter types — only the empty object `{}` is accepted — so object operands are not part of the supported surface. The same type-aware behaviour applies to `query` as well as `updateVector`, `deleteVectors` and `upsert` with a `deleteFilter`.
