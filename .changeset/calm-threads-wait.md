---
'@mastra/react': minor
---

Added `useKeepAgentMessages`, which keeps the last page of a thread's history for five minutes after the thread closes. When the thread opens again, `useAgentMessages` returns that page right away as placeholder data, and replaces it once the server has answered. Nothing is kept when the server refuses the thread or when it is deleted with `useDeleteThread`.

```tsx
import { useChat } from '@mastra/react/chat';
import { useAgentMessages, useKeepAgentMessages } from '@mastra/react/hooks/agents';

const { data, isPlaceholderData } = useAgentMessages({ agentId, threadId, memory: true });
const { messages, isRunning } = useChat({ agentId, threadId, initialMessages: data?.messages });

useKeepAgentMessages({ agentId, threadId, isRunning });
```

While `isPlaceholderData` is true, the messages may be out of date, so don't let anyone act on them, for example on a tool approval.

`useChat` also starts from its `initialMessages` on the first render instead of the second.
