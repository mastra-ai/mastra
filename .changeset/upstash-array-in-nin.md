---
'@mastra/upstash': patch
---

Fixed `$in` and `$nin` filters on array metadata in `UpstashVector`. When a field held an array, such as `tags: ['keep', 'blue']`, `$in` matched nothing and `$nin` matched everything, so `deleteVectors` with a `$nin` filter also deleted the vectors it should have kept. Now `$in` matches when any element of the array is in the list, and `$nin` matches only when no element is. Both still work on fields that hold a single value.
