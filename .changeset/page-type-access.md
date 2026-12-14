---
'@mastra/core': minor
---

Added `pageTypeAccess` and opt-in discovery routes to Knowledge. Scoped reads respect same-scope ancestors and apply visibility before pagination, child counts and pinned delivery. Held scopes remain discoverable by default. Upgrade storage adapters alongside core: scoped reads require page projection support, and publishing routes requires a route store.
