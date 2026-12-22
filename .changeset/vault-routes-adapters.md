---
'@mastra/elysia': patch
'@mastra/nestjs': patch
---

Fixed the Vault route appearing when no Vault is configured. The NestJS adapter no longer serves it, and the Elysia OpenAPI document no longer lists it, unless `vault` is set on `Mastra`.
