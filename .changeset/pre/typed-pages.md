---
'@mastra/core': minor
---

Added structured Knowledge pages and strict child collections to the in-memory store. Hosts can replace page properties at an expected version while keeping page and sequence item schemas independent. Upgrade the adapter alongside core and check `pageRecordsV1` before enabling structured writes. Existing pages need no schema. New or replaced page properties accept up to 16 KiB of UTF-8 JSON.
