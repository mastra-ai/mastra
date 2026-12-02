---
'@mastra/react': minor
---

Added a per-message `resourceId` to `useChat().sendMessage()`. Pass it with `threadId` to send into a thread owned by another resource than the one the chat opened on, such as a thread your server just created for a new session. Stopping that run and approving or declining its tool calls then act on the same thread. It defaults to the chat's `resourceId`, so existing calls are unchanged.

```tsx
const { sendMessage } = useChat({ agentId, resourceId: userId });

await sendMessage({ message: 'Start here', threadId: thread.id, resourceId: thread.resourceId });
```
