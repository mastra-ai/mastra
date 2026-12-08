---
'@mastra/core': minor
---

Added `reattach` to `FactorySandboxContext`. Set to `'required'`, it asks the provider to attach to the sandbox stored in `sandboxId` or fail, never to create a new one. Factory uses it to read a session's files from a server that didn't start the session. The field is optional, so existing providers compile unchanged. A provider that can reattach by id should forward it to its sandbox:

```ts
class MyFactorySandbox extends FactorySandbox {
  readonly provider = 'my-provider';

  create(ctx: FactorySandboxContext) {
    return new MySandbox({ id: ctx.sessionId, sandboxId: ctx.sandboxId, reattach: ctx.reattach });
  }
}
```
