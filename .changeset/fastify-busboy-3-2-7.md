---
'@mastra/express': patch
'@mastra/fastify': patch
'@mastra/koa': patch
'@mastra/nestjs': patch
---

Multipart uploads that end in the middle of a part are now reported as a parse error to the request handler instead of raising an error the handler cannot observe.

dependencies updates:
  - Updated dependency [`@fastify/busboy@^3.2.7` ↗︎](https://www.npmjs.com/package/@fastify/busboy/v/3.2.7) (from `^3.2.4`, in `dependencies`)
