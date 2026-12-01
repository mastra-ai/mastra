---
'@mastra/core': minor
'@mastra/code-sdk': minor
---

`AgentController.createSession()` and `createMastraCode()` take a new `resumeLatestThread` option. Set it to `false` to start a session without binding the most recent thread in its scope:

```ts
const session = await controller.createSession({ createInitialThread: false, resumeLatestThread: false });
```

`@mastra/code-sdk` now needs `@mastra/core` `>=1.87.0-alpha.19`, the first Core release with `resumeLatestThread`. With an older Core, `createMastraCode({ resumeLatestThread: false })` would still resume the latest thread.
