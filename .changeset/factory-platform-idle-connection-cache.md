---
'@mastra/factory': patch
---

Reuse a Platform Connect connection listing for longer when it has no active connection. Previously every listing was reused for 30 seconds, so an integration with no active connection kept re-asking the platform on each poll interval. A listing with no `active` connection is now idle: it is reused for at least five minutes, and a longer configured `cacheTtlMs` extends that reuse, while a listing that has an active connection keeps its 30-second reuse. `invalidateConnections()` and `fresh` reads still bypass the cache immediately, and a connection made outside the Factory is still discovered without a restart within that idle reuse window.
