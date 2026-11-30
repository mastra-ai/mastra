---
'@mastra/playground-ui': minor
---

`ThreadsCard.FilterMenu` filters by when a thread was last updated (any time, past 24 hours, 7 days or 30 days), and Clear filters resets it. `recency` and `onRecencyChange` are required, so existing callers need to add them. Use `updatedWithin` to apply the picked window to your threads.

**Before**

```tsx
<ThreadsCard.FilterMenu
  agents={agents}
  agentIds={agentIds}
  onAgentIdsChange={setAgentIds}
  visibility={visibility}
  onVisibilityChange={setVisibility}
/>
```

**After**

```tsx
import { ThreadsCard, updatedWithin } from '@mastra/playground-ui/domains/managed-agents';
import type { ThreadRecencyFilter } from '@mastra/playground-ui/domains/managed-agents';

const [recency, setRecency] = useState<ThreadRecencyFilter>('any');
const shown = threads.filter(thread => updatedWithin({ updatedAt: thread.updatedAt, recency }));

<ThreadsCard.FilterMenu
  agents={agents}
  agentIds={agentIds}
  onAgentIdsChange={setAgentIds}
  visibility={visibility}
  onVisibilityChange={setVisibility}
  recency={recency}
  onRecencyChange={setRecency}
/>;
```
