---
'@mastra/core': patch
---

Reject `Retry-After` timestamps that are not valid HTTP dates, including impossible calendar dates, and interpret legacy asctime HTTP dates as UTC so retry delays no longer depend on the host timezone or mask valid nested headers.
