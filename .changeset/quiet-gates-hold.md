---
'@mastra/code-sdk': minor
---

Added a `preToolGate` option to `createMastraCode`. It runs before every tool call executes, including a call resumed by an approval, and the call waits for it to settle. Use it to hold tools back while your app changes something they depend on, such as the files they work on.

```ts
const code = await createMastraCode({
  preToolGate: async ({ toolName, context }) => {
    await workspaceIsReady(context.requestContext);
  },
});
```
