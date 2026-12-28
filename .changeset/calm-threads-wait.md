---
'@mastra/react': minor
---

Added `useAgentThreadPreview`, which shows a reopened thread as it was left while its history loads. The messages stay in memory only, and are dropped when the history can't be loaded, when the thread is deleted with `useDeleteThread`, or when the query cache is cleared.

```tsx
import { useChat } from '@mastra/react/chat';
import { useAgentMessages, useAgentThreadPreview } from '@mastra/react/hooks/agents';

const history = useAgentMessages({ agentId, threadId, memory: true });
const chat = useChat({ agentId, threadId, initialMessages: history.data?.messages });
const { messages, isPreview } = useAgentThreadPreview({
  agentId,
  threadId,
  isHistoryLoading: history.isLoading,
  messages: chat.messages,
  activeRunId: chat.activeRunId,
});
```
