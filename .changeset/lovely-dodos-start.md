---
'@mastra/react': patch
---

Fixed failed runs in `useChat` showing the raw model error, including the whole model request (system prompt, conversation and tool schemas), as the reply's text. A failed run now arrives as an `error` part holding only the error's name, message and provider details (status code, response body, request id, model id), the same part the server saves in thread history. The message still has `metadata.status: 'error'`.

Apps that read the failure from a text part must read the `error` part instead:

```ts
// Before
const text = message.content.parts.find(part => part.type === 'text')?.text; // '{"name":"AI_APICallError","url":...}'

// After
const failure = message.content.parts.find(part => part.type === 'error')?.error; // { name, message, statusCode, ... }
```

`MessageFactory`'s `Error` status slot receives the failure's message as `text`.

A thread whose last run failed also no longer shows the failure twice when it opens or when its stream reconnects.
