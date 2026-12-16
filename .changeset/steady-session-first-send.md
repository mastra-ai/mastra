---
'@mastra/playground-ui': minor
'@mastra/react': minor
---

Fixed flicker when the first message of a new agent session is sent.

- The sent message stays one bubble when the server confirms it, so its fade-in no longer replays.
- `ManagedAgentSessionProvider` takes a `newThread` prop. A host that mints the thread id up front passes it with `newThread`, and the prompt shows at once instead of a loading skeleton.
- While a draft waits on its Factory or session setup, you can keep typing, but sending stays blocked so nothing goes out twice. Once a prompt is sent and waits for its model, the composer shows it read-only until it goes out.
- `useChat`'s `sendMessage` keeps a `clientMessageId` the caller passes, so a message the app already shows keeps its key. This includes the signals fallback route, and the legacy stream route, where the message no longer stays pending.
- `useChat` returns `queueMessage`, which queues a message behind the thread's active run. The message shows at once under its `clientMessageId`, stays one bubble until the server's copy replaces it, and goes away if the server refuses or cancels it.
- A queued follow-up stays one bubble when the server shows it and when its run starts. If the server cancels it, it goes away and doesn't come back.
- `followUp` takes an optional second argument; existing implementations keep working. To keep the bubble that already shows the message, pass its id:

```ts
const shownMessageId = localUser(text);
await followUp(text, { shownMessageId });
```
