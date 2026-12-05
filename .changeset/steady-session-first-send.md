---
'@mastra/playground-ui': minor
'@mastra/react': patch
---

Fixed flicker when the first message of a new agent session is sent.

- The sent message stays one bubble when the server confirms it, so its fade-in no longer replays.
- `ManagedAgentSessionProvider` takes a `newThread` prop. A host that mints the thread id up front passes it with `newThread`, and the prompt shows at once instead of a loading skeleton.
- Typing stays possible while a draft is held, for example while it starts or waits on its model or Factory. Sending stays blocked, so nothing goes out twice.
- `useChat`'s `sendMessage` keeps a `clientMessageId` the caller passes, so a message the app already shows keeps its key.
- A queued follow-up stays one bubble when the server shows it.

**Breaking for hosts that implement `ChatSessionActionsApi`:** `followUp` now takes the same message object as `send`, so it can carry the id of the bubble already showing the message.

```ts
// Before
followUp: (text: string) => Promise<unknown>;

// After
followUp: (message: { text: string; shownMessageId?: string }) => Promise<unknown>;
```

Queue `message.text` as before. To keep the shown bubble, pass `message.shownMessageId` as the queued message's `clientMessageId` metadata.
