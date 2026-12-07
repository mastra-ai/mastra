---
'@mastra/core': minor
---

Fixed Slack and other chat replies failing with "Tool not found" when an evented agent runs its tool calls on a different server than the model step. Register the reply tool on the agent so every server can rebuild it; reply mode now uses the agent's tool instead of adding its own.

```ts
import { createChannelReplyTool, resolveChannelRenderContext } from '@mastra/core/channels';

const agent = new Agent({
  // ...
  tools: ({ requestContext }) => ({
    ...createChannelReplyTool(requestContext, {
      resolveRender: ctx => resolveChannelRenderContext(ctx, () => agent.getChannels()),
    }),
  }),
});
```
