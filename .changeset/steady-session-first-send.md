---
'@mastra/playground-ui': patch
'@mastra/react': patch
---

Fixed flicker when the first message of a new agent session is sent.

- The sent message stays one bubble when the server confirms it, so its fade-in no longer replays.
- `ManagedAgentSessionProvider` takes a `newThread` prop. A host that mints the thread id up front passes it with `newThread`, and the prompt shows at once instead of a loading skeleton.
- The composer stays focusable while a draft session starts. Sending stays blocked, so nothing goes out twice.
- When neither the session nor the person picked a thinking level, the picker shows "Default" instead of a level that was never sent.
- `useChat`'s `sendMessage` keeps a `clientMessageId` the caller passes, so a message the app already shows keeps its key.
- A queued follow-up stays one bubble when the server shows it.
- The model picker keeps the models it showed while a new session's own model list loads, instead of locking.
- Binding a card to a session refreshes that session's card list, so the session page shows its card as soon as it opens.
