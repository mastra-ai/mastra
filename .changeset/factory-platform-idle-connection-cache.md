---
'@mastra/factory': patch
---

Reuse a Platform Connect connection listing for longer when it has no active connection. Previously every listing was reused for 30 seconds, so an integration with no active connection kept re-asking the platform on each poll interval. A listing with no `active` connection is now idle: it is reused for up to five minutes, while a listing that has an active connection keeps its 30-second reuse. `invalidateConnections()` and `fresh` reads still bypass the cache immediately, and a connection made outside the Factory is still discovered without a restart within the five-minute window.
