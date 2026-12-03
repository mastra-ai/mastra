---
'@mastra/nestjs': patch
---

Fixed built-in routes that are marked public, such as the MCP Server Card, returning `401` in NestJS apps that configure `server.auth`. They are now public, as with the other server adapters.
