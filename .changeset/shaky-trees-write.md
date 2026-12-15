---
'@mastra/hono': patch
'@mastra/express': patch
'@mastra/fastify': patch
'@mastra/koa': patch
'@mastra/elysia': patch
'@mastra/nestjs': patch
---

Route handlers now receive the request input as the client sent it, so an observability reader forwards bodies without defaults added by validation.
