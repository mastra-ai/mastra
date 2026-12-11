---
'@mastra/react': patch
---

`useBindCardSession` now resolves only after it has read the session's cards. Before, it resolved first and refreshed them in the background, so a thread opened right after a bind showed its card panel loading. A failed read doesn't fail the bind.
