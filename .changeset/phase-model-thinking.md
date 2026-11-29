---
'@mastra/factory': minor
---

Board phases can now store the model and thinking level their runs should use, as `runner.model` (a `provider/model` id) and `runner.thinking`. Factory checks and saves both, but its own runs do not apply them yet. A host that runs a phase on its own agent turns them into stream options with `phaseStreamOptions`:

```ts
import { phaseStreamOptions } from '@mastra/factory/boards';

const options = phaseStreamOptions({ model: 'anthropic/claude-sonnet-5.5', thinking: 'high' });
// { model: 'mastra/anthropic/claude-sonnet-5.5', providerOptions: { anthropic: { thinking: { type: 'adaptive', ... }, effort: 'high' } } }
await agent.stream(prompt, options);
```
