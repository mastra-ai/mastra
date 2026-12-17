---
'@mastra/observability': patch
---

Fixed `SensitiveDataFilter` hiding every field named `key` in traces. A bare `key` usually holds data, such as a cache key or a Knowledge item key, so it now stays visible by default. Credential names like `apiKey` and `privateKey` are still redacted, and `secretKey` and `accessKey` are now redacted too.

If you store credentials in a field named `key`, pass your own `sensitiveFields` list that includes `key`.

Fixes #33738
