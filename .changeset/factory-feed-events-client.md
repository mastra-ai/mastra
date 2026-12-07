---
'@mastra/client-js': minor
---

Added `Factory.feedEvents({ signal, idleTimeoutMs })`, which opens a project's live feed under the Factory's base path and returns it as a `ReadableStream<FactoryFeedEvent>`: `{ type: 'feed' }` when the board changed, `{ type: 'move', answer }` when a move ended. A refused feed fails with `FactoryRequestError`, and so does a feed that sends nothing, not even the server's keep-alive ping, for `idleTimeoutMs` (60 seconds by default), so a dead connection doesn't hang the reader.

Before, a host fetched the feed's `text/event-stream` response, parsed its `event:` and `data:` lines and timed the pings itself. Now each frame arrives as a `FactoryFeedEvent`:

```ts
// Before
const response = await fetch(`${baseUrl}/web/factory/projects/${factoryProjectId}/feed-events`, { signal });
// ...split response.body into frames, read `event:` and JSON.parse each `data:`

// After
const reader = (await factory.feedEvents({ signal })).getReader();
for (;;) {
  const { done, value: event } = await reader.read(); // rejects with FactoryRequestError after 60 s of silence
  if (done) break;
  if (event.type === 'feed')
    refreshBoard(); // the board changed
  else settleMove(event.answer); // { inputId, status: 'accepted' } or { inputId, status: 'rejected', code, reason }
}
```

Added `Factory.knowledgeChanges({ signal })`, the project's Knowledge writes as a stream of `KnowledgeChangeNotice`, read the same way. A change that isn't valid JSON fails the stream, so the reader reconnects; one that isn't an object is skipped.

Server-sent event streams, such as `Knowledge.events()`, now also read frames whose lines end in a lone `\r`.
