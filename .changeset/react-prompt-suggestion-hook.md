---
'@mastra/react': minor
---

Added `useAgentPromptSuggestion()` and `usePromptSuggestion()` to show the message the user is likely to send next in a chat composer.

```tsx
import { useAgentPromptSuggestion } from '@mastra/react/hooks/agents';

const suggestion = useAgentPromptSuggestion({ agentId, threadId, resourceId, isRunning });

<textarea placeholder={suggestion?.text ?? 'Message the agent'} />;
```

The hook fetches a suggestion each time a run ends in the current view, hides it while a run is active, and cancels the pending request when a new run starts. Opening an existing conversation fetches nothing, so browsing old threads costs no model calls. `usePromptSuggestion()` takes your own `suggest` function, for example an agent controller session's `suggestNextPrompt`.
