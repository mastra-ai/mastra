---
'@mastra/core': patch
---

Fixed `SimpleAuth` accepting built-in object property names such as `constructor`, `__proto__` or `toString` as valid tokens. Requests using one of these names in the `Authorization` header, the `mastra-token` cookie or the sign-in form are now rejected; only the tokens you configure are accepted.
