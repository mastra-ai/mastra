---
'@mastra/connect': minor
---

Added a Gong toolset to Mastra Connect with 64 tools for reading calls, transcripts, call media, and activity stats, managing Gong Engage flows, tasks, and permission profiles, uploading calls and CRM data, and handling data-privacy requests.

```typescript
import { Agent } from '@mastra/core/agent';
import { tools } from '@mastra/connect';

const agent = new Agent({
  id: 'gong-agent',
  name: 'Gong agent',
  instructions: 'You help people work with Gong conversation data.',
  model: 'openai/gpt-6-luna',
  tools: tools({ providers: ['gong'], requireApproval: true }),
});
```

The upstream Gong template returned a fabricated example call when a call id was not found; the generated `gong_get_call` tool instead raises a typed not-found error so agents never receive made-up call data.
