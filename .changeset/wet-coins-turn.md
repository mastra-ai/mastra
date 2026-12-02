---
'@mastra/core': patch
---

Reject non-HTTP-date `Retry-After` timestamps and interpret legacy asctime HTTP dates as UTC so retry delays no longer depend on the host timezone or mask valid nested headers.
