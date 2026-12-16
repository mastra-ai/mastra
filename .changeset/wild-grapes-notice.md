---
'@mastra/core': minor
---

Added `visibility: 'requester'` to channel `toolDisplay` post results. The message shows only to the person whose message started the run, so nobody else in a shared channel can press its Approve, Deny or connect buttons. On Slack it posts as an ephemeral message; DMs and runs nobody started still post to everyone.

```ts
toolDisplay: event =>
  event.kind === 'approval' ? { kind: 'post', message: approvalCard(event), visibility: 'requester' } : undefined;
```
