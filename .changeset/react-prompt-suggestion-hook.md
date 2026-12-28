---
'@mastra/react': minor
---

`useChat()` now returns the message the user is likely to send next as `promptSuggestion`, when the agent makes one. It arrives on the thread subscription, so it needs `enableThreadSignals`. The hook never asks a run for one: the agent's `defaultOptions` decide that on the server.

```tsx
import { threadPromptSuggestion, useChat } from '@mastra/react/chat';

const { promptSuggestion } = useChat({
  agentId,
  threadId,
  enableThreadSignals: true,
  initialPromptSuggestion: threadPromptSuggestion(thread.metadata),
});

<textarea placeholder={promptSuggestion ?? 'Message the agent'} />;
```

`promptSuggestion` is `undefined` while a run is going and once a newer message follows the reply it was made for. When the conversation opens, it offers the suggestion saved on the thread without a model call: pass it as `initialPromptSuggestion`, or use `withInitialHistory`, which brings it along.
