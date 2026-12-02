---
'@mastra/react': minor
---

Fixed failed runs in `useChat` showing the error object as the reply's text, as JSON. A failed run now arrives as an `error` part holding the error's public details (name, message, status code and what the provider said), the same part the server saves in thread history. Request details an older server sent along, such as the request body and headers, are no longer kept in the chat. The message still has `metadata.status: 'error'`.

Apps that read the failure from a text part must read the `error` part instead:

```ts
// Before
const text = message.content.parts.find(part => part.type === 'text')?.text; // '{"name":"AI_APICallError",...}'

// After
const failure = message.content.parts.find(part => part.type === 'error')?.error; // { name, message, statusCode, ... }
```

`MessageFactory`'s `Error` status slot receives the failure's message as `text`.

A thread whose last run failed no longer shows the failure twice when it opens or when its stream reconnects: the failure the server saved and the one it sends again are matched by their run, so two runs that failed the same way still show two failures.

`@mastra/react` now requires `@mastra/core` 1.80 or later.
