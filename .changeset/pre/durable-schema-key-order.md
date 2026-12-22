---
'@mastra/core': patch
---

Fixed durable agents sending the structured output schema with its fields in a different order after the first step when runs are stored in Postgres. Every step now sends the fields in the order you declared them, which keeps provider prompt caching working.
