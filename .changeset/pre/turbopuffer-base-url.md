---
'@mastra/turbopuffer': patch
---

Fixed `TurbopufferVector` ignoring the `baseUrl` option. Without `TURBOPUFFER_REGION` the constructor threw, and with it set, requests went to that region instead of `baseUrl`. A fixed `baseUrl` now works on its own and takes precedence over `TURBOPUFFER_REGION`. When `baseUrl` is omitted, the region still comes from the environment.
