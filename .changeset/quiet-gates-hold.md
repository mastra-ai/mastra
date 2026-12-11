---
'@mastra/code-sdk': minor
---

Added a `preToolGate` option to `createMastraCode`. It runs before every tool call of the main agent executes, including a call resumed by an approval, and the call waits for it to settle. Use it to hold tools back while your app changes something they depend on, such as the files they work on. Throwing from it fails the call without running the tool.

```ts
import type { RequestContext } from '@mastra/core/request-context';

const code = await createMastraCode({
  preToolGate: async ({ toolName, context }) => {
    const { requestContext } = context as { requestContext?: RequestContext };
    await workspaceIsReady(toolName, requestContext);
  },
});
```
