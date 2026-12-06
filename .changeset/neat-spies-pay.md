---
'@mastra/express': patch
'@mastra/fastify': patch
'@mastra/nestjs': patch
'@mastra/koa': patch
---

Improved multipart handling in the Express, Fastify, Koa and NestJS adapters: uploaded files and regular form fields are now classified correctly when a part's headers reach the parser's size limit.
