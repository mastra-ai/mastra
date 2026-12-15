---
'@mastra/core': minor
---

Added a `scope` option to `AnthropicCacheProcessor` and an `inputProcessors` option to subagents and the goal judge, so internal agents can opt into prompt caching.

`scope: 'system'` marks system messages only. Use it for one-shot calls, whose latest message is never sent again, so a mark on it would be a cache write nobody reads. The default, `'conversation'`, is unchanged.

```ts
import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { AnthropicCacheProcessor } from '@mastra/core/processors';

const cache = new AnthropicCacheProcessor({ ttl: '5m', scope: 'system' });

const controller = new AgentController({
  // ...
  subagents: [
    { id: 'explore', name: 'Explore', description: 'Reads code', instructions: '...', inputProcessors: [cache] },
  ],
});

const agent = new Agent({
  // ...
  goal: { judge: 'anthropic/claude-haiku-5-5', inputProcessors: [cache] },
});
```

`AgentControllerSubagent.inputProcessors` runs on the subagent's Agent; a forked run keeps the parent's processors. `GoalConfig.inputProcessors` runs on the default judge's Agent and is ignored with a custom `scorer`. Both default to none, so no agent starts caching unless you add a processor.
