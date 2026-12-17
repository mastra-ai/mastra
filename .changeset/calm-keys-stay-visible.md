---
'@mastra/observability': patch
---

Fixed `SensitiveDataFilter` hiding every field named `key` in traces. A bare `key` usually holds data, such as a cache key or a Knowledge item key, so it now stays visible by default. Credential names like `apiKey` and `privateKey` are still redacted, and `secretKey` and `accessKey` are now redacted too.

If you store credentials in a field named `key`, pass a `sensitiveFields` list that includes `key`. This list replaces the defaults. Also include each default name you still want redacted, such as `password` and `token`.

Fixes #33738
