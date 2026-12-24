---
'@mastra/core': patch
---

Fixed trace scoring running the wrong scorer when one scorer's name matches another scorer's ID. `getScorerById()` now checks every ID before it falls back to names.
