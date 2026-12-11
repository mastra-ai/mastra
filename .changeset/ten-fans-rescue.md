---
'@mastra/code-sdk': patch
---

Notifications sent with `idempotencyKey` through Mastra Code's notification storage now use the store's atomic insert, so a repeated key is stored once.
