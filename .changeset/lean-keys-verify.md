---
'@mastra/auth': patch
---

`@mastra/auth` now verifies tokens with `jose` instead of `jsonwebtoken` and `jwks-rsa`, so installing it pulls in fewer packages. Tokens, secrets, JWKS URLs, and options work as before.

Verification failures are now `jose` errors instead of `jsonwebtoken` errors. If you matched on names like `TokenExpiredError` or on error messages, switch to the `jose` error codes, for example `ERR_JWT_EXPIRED` and `ERR_JWT_CLAIM_VALIDATION_FAILED`.
