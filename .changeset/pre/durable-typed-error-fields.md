---
'@mastra/core': patch
---

Fixed durable agents dropping `status`, `code` and `expose` from errors that fail a run. An error thrown from memory or storage (for example a 403 refusal) now reaches `generate()` and the stream's error chunk with those fields, so a server can tell a refusal from an internal crash, as it can with a regular agent.
