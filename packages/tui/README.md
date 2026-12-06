# @mastra/tui

Terminal chat UI for any Mastra `Agent`. The same UI works with a local `new Agent()` and a `PlatformAgent` running on Mastra Platform.

Requires Node.js 26.4 or later (OpenTUI native renderer).

```typescript
import { renderTUI } from '@mastra/tui';

await renderTUI({ agent, resourceId: 'user-123', threadId: 'thread-abc' });
```

The UI uses only the agent's thread methods (`subscribeToThread`, `sendMessage`, `queueMessage`, `abortThreadStream`, `approveToolCall`, `declineToolCall`). Every client on the same thread sees the same messages, tool calls, and approval prompts.

Keys: `Enter` sends (queues if a run is active), `Esc` aborts the run, `y`/`n` answers a tool approval, `Ctrl+C` exits.

To build your own UI, use `AgentChatSession` directly:

```typescript
import { AgentChatSession } from '@mastra/tui';

const session = new AgentChatSession({ agent, resourceId, threadId });
session.onChange(state => console.log(state.items, state.pendingApproval));
await session.start();
await session.send('Hello');
```
