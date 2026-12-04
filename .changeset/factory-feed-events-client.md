---
'@mastra/client-js': minor
---

Added `Factory.feedEvents({ signal })`, which opens a project's live feed under the Factory's base path and returns it as a stream of typed events. A refused feed fails with `FactoryRequestError`.

Before, a host fetched the feed's `text/event-stream` response and parsed its `event:` and `data:` lines itself. Now each frame arrives as a `FactoryFeedEvent`:

```ts
// Before
const response = await fetch(`${baseUrl}/web/factory/projects/${factoryProjectId}/feed-events`, { signal });
// ...split response.body into frames, read `event:` and JSON.parse each `data:`

// After
const reader = (await factory.feedEvents({ signal })).getReader();
for (;;) {
  const { done, value: event } = await reader.read();
  if (done) break;
  if (event.type === 'feed') refreshBoard(); // the board changed
  if (event.type === 'move') settleMove(event.answer); // { inputId, status: 'accepted' } or { inputId, status: 'rejected', code, reason }
  // `ping` is the server's keep-alive: a feed that stops sending even those is gone.
}
```

Added `Factory.knowledgeChanges({ signal })`, the project's Knowledge writes as a stream of `KnowledgeChangeNotice`, read the same way.

Server-sent event streams, such as `Knowledge.events()`, now also read frames whose lines end in a lone `\r`.
