---
'@mastra/react': patch
---

`useSessionCard`, `useDraftCard` and `useCardSessionPanel` now return the board catalog's `agents`, so a card session's stage bar can name the agent that runs each phase. They come from the catalog read the hooks already make, with no extra request.
