---
'@mastra/react': patch
---

Fixed failed runs in `useChat` showing the error object as the reply's text, as JSON. The reply's text is now the failure's message, such as `Service overloaded`, and the message still has `metadata.status: 'error'`. Request details an older server sent with the error, such as the request body and headers, no longer reach the chat.

A run that failed now says why once, also when the thread's stream reconnects or a reopened thread replays the failure. When history holds the failed reply as saved, the chat shows the saved reply, with its `error` part, in place of what it streamed, and keeps the message that says why the run failed.

An app that draws `error` parts can skip that message for runs whose saved reply holds one; both carry the run id:

```tsx
const { messages } = useChat({ agentId, threadId, resourceId, withInitialHistory: true });

const savedFailures = new Set(
  messages.filter(m => m.content.parts.some(p => p.type === 'error')).map(m => m.content.metadata?.runId),
);
const shown = messages.filter(
  m => !(m.content.metadata?.status === 'error' && savedFailures.has(m.content.metadata?.runId)),
);
```
