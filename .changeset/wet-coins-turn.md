---
'@mastra/core': patch
---

Reject `Retry-After` values that are not valid HTTP dates — including impossible calendar dates and out-of-range times of day — read RFC 850 two-digit years with HTTP's base mapping and more-than-50-years-in-the-future rule, and interpret legacy asctime HTTP dates as UTC, so retry delays no longer depend on the host timezone or mask valid nested headers.
