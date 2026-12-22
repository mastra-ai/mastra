---
'@mastra/core': patch
'@mastra/server': patch
'@mastra/hono': patch
'@mastra/express': patch
'@mastra/fastify': patch
'@mastra/koa': patch
'@mastra/elysia': patch
---

Added an optional third argument to `onValidationError` hooks containing the original request body for body validation errors, so a hook can build its response from the original request. Query and path validation errors receive `undefined`.

```ts
onValidationError: (error, context, input) => ({
  status: 400,
  body: { error: 'Invalid request', id: (input as { id?: string } | undefined)?.id },
}),
```
