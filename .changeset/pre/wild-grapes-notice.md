---
'@mastra/core': minor
---

Added `visibility: 'requester'` to channel `toolDisplay` post results. The message shows only to the person whose message started the run, so nobody else in a shared channel can press its Approve, Deny or connect buttons. On Slack it posts as an ephemeral message. It posts to everyone in DMs, in runs nobody started, and on platforms without ephemeral messages; there, only the requester can still answer it (set `toolApprovers: 'requester'` to enforce that on every server). If the requester writes again without answering a private card, it's declined and their message is answered. Anyone else who writes or presses its buttons is told privately who the run is waiting on. When a server that didn't post the approval card handles the click, the resumed run's private messages go to the person who answered it.

```ts
toolDisplay: event =>
  event.kind === 'approval' ? { kind: 'post', message: approvalCard(event), visibility: 'requester' } : undefined;
```
