---
'@mastra/core': patch
'@mastra/server': patch
'@mastra/hono': patch
'@mastra/express': patch
'@mastra/fastify': patch
'@mastra/koa': patch
'@mastra/elysia': patch
---

`onValidationError` hooks now receive the raw value that failed validation as an optional third argument (the request body for body errors), so a hook can build its response from the original request.

```ts
onValidationError: (error, context, input) => ({
  status: 400,
  body: { error: 'Invalid request', id: (input as { id?: string } | undefined)?.id },
}),
```
