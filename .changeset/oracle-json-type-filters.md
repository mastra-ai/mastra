---
'@mastra/oracledb': patch
---

Fixed metadata filters in `@mastra/oracledb` matching values of the wrong JSON type. `{ flag: false }` no longer matches the string `"false"`, `{ n: 1 }` no longer matches `"1"`, and `{ k: null }` only matches an explicit `null` (not missing keys, arrays or objects). Each `$in`/`$nin` value is compared using its own type. `$ne` and `$nin` still skip records where the key is missing or `null`, but `$ne` now keeps arrays and objects, which it used to drop. The fix also applies to filter-based `deleteVectors` and `updateVector`, so they no longer change records of the wrong type.
