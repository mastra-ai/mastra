---
'@mastra/playground-ui': patch
---

Improved how much code an app downloads when it uses `EmptyStateArt`. Each drawing now loads with its own styles the first time it is shown, and its space is reserved so nothing moves when it appears. Before, using one drawing shipped all 43. The drawings for failed requests (`disconnected`, `server-error`, `rate-limited`, `locked` and `not-a-member`) are still included, so they show without a connection.
