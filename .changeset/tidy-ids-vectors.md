---
'@mastra/mongodb': patch
'@mastra/s3vectors': patch
---

Vector IDs and MongoDB claim tokens are now generated with the runtime's built-in `crypto.randomUUID()`. These packages no longer depend on `@lukeed/uuid`. Generated values are still random v4 UUIDs, so you don't need to change anything.
