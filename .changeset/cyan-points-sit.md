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

Fixed a chat reply being posted twice when its tool step is retried after the post went through, for example when a server dies before saving the result. The reply tool now records each call on the memory thread before posting and skips calls it has already posted. The records are cleared when the run ends.
