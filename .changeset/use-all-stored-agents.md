---
'@mastra/react': minor
---

Added `useAllStoredAgents` to `@mastra/react/hooks/agents`. It reads every stored agent matching the filters, a page at a time, and returns them as one list. It stays pending until the last page arrives and fails if any page does, so a check across all agents never sees only part of them.

```tsx
import { useAllStoredAgents } from '@mastra/react/hooks/agents';

const { data: agents, isPending } = useAllStoredAgents({ status: 'published' });
```
