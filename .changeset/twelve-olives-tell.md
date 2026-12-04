---
'@mastra/psychoscript': minor
---

Added `@mastra/psychoscript`, Code Mode on the psychoscript interpreter. The agent gets an `execute` tool that runs a model-written JavaScript program calling its tools, in-process and without a sandbox. Requires Node.js 24 or later.

```typescript
import { Agent } from '@mastra/core/agent';
import { PsychoscriptCodeModeProcessor } from '@mastra/psychoscript';

const agent = new Agent({
  id: 'support',
  name: 'support',
  instructions: 'You help customers with their orders.',
  model: 'openai/gpt-6.2-sol',
  tools: { getOrder, refund },
  inputProcessors: [new PsychoscriptCodeModeProcessor({ checkpointSecret: process.env.CODE_MODE_CHECKPOINT_SECRET! })],
});
```

Programs are checkpointed to the server cache. Nested tools can ask for approval or call `suspend()`, and the program continues after the response. With a persistent cache (Redis, Valkey, or Convex), a durable agent resumes a program after a restart.

See [Code Mode on psychoscript](https://mastra.ai/docs/agents/psychoscript-code-mode) for setup and known limits.
