---
'@mastra/core': patch
---

Reject `Retry-After` dates that are not valid HTTP dates — including impossible calendar dates, weekdays that do not match the date, and out-of-range times of day — while delay-seconds values such as `Retry-After: 30` still work. RFC 850 two-digit years use HTTP's base mapping and more-than-50-years-in-the-future rule, explicit four-digit years are kept as written, and legacy asctime HTTP dates are read as UTC, so retry delays no longer depend on the host timezone or mask valid nested headers.
