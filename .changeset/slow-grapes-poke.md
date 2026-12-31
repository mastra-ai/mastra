---
"@mastra/cloudflare-d1": patch
---

Fixed Cloudflare D1 message lookups that could return a different message when timestamps matched. Includes now return the requested ID and its neighbours. Pages and context use message ID to break ties in the requested direction.

On startup, the store creates an index on thread ID, creation time and message ID if it doesn't exist. Building it scans existing messages and may incur Cloudflare read and write charges. If the build fails, startup continues with a warning and retries on the next startup. After verifying both indexes, the store removes its shorter thread and creation time index to avoid sorting entire threads. If removal fails, startup continues with a warning.
