---
'@mastra/playground-ui': patch
'@mastra/react': patch
---

Fixed flicker when the first message of a new agent session is sent.

- The sent message stays one bubble when the server confirms it, so its fade-in no longer replays.
- `ManagedAgentSessionProvider` takes a `newThread` prop. A host that mints the thread id up front passes it with `newThread`, and the prompt shows at once instead of a loading skeleton.
- Typing stays possible while a draft is held, for example while it starts or waits on its model or Factory. Sending stays blocked, so nothing goes out twice.
- `useChat`'s `sendMessage` keeps a `clientMessageId` the caller passes, so a message the app already shows keeps its key.
- A queued follow-up stays one bubble when the server shows it.
- `followUp` takes an optional second argument; existing implementations keep working.
