---
'@mastra/react': minor
---

Added `useKeepAgentMessages`, which keeps the last page of a thread's history for five minutes after the thread closes. When the thread opens again, `useAgentMessages` returns that page right away as placeholder data, and replaces it once the server has answered. Nothing is kept when the server refuses the thread or when it is deleted with `useDeleteThread`, even if you pass your own `onSuccess`.

```tsx
import { useChat } from '@mastra/react/chat';
import { useAgentMessages, useKeepAgentMessages } from '@mastra/react/hooks/agents';

const { data, isPlaceholderData } = useAgentMessages({ agentId, threadId, memory: true });
const { messages, isRunning, isAwaitingToolApproval } = useChat({
  agentId,
  threadId,
  initialMessages: isPlaceholderData ? undefined : data?.messages,
});
const shownMessages = isPlaceholderData || messages.length === 0 ? data?.messages : messages;

useKeepAgentMessages({ agentId, threadId, isRunning: isRunning || isAwaitingToolApproval });
```

While `isPlaceholderData` is true, the messages may be out of date: show them, but don't let anyone act on them and don't start the chat from them. Pass the same `threadId`, `agentId` and `requestContext` to both hooks. A thread that closes during a run is not kept.
