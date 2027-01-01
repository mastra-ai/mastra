---
"@mastra/cloudflare": patch
---

Fixed message lookups in Cloudflare Durable Objects. Included messages now use ID lookups and indexed neighbour queries. Messages saved in the same millisecond sort by ID in the requested direction.

On startup, the store creates an index on thread ID, creation time and message ID if it doesn't exist. Building it scans existing messages and may incur Cloudflare read and write charges. If the build fails, startup continues with a warning and retries on the next startup. After verifying both indexes, the store removes its shorter thread and creation time index to avoid sorting entire threads. If removal fails, startup continues with a warning.
