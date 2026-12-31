---
'@mastra/upstash': patch
---

Fixed `$in` and `$nin` filters on array metadata in `UpstashVector`. When a field held an array, such as `tags: ['keep', 'blue']`, `$in` matched nothing and `$nin` matched everything, so `deleteVectors` with a `$nin` filter also deleted the vectors it should have kept. Both now match when any element of the array is in the list, and still work on fields that hold a single value.
