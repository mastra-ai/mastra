---
'@mastra/core': minor
---

Added `pageTypeAccess` and opt-in discovery routes to Knowledge. Scoped reads respect same-scope ancestors and apply visibility before pagination, child counts and pinned delivery. Held scopes remain discoverable by default. Upgrade storage adapters alongside core: protected reads require page projection support, including any store whose property schemas mark a type `sensitive`, and publishing routes requires a route store. Protected structural writes require placement guards. Trusted hosts can pass `allowVisibilityChange` with an expected page identity and version to move a page out of a protected folder. Scoped requests recheck grants and ancestry. Pin delivery refreshes visibility on every step.
