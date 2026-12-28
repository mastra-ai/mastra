---
'@mastra/temporal': patch
---

Fixed nested workflows in `.branch()`, `.dowhile()`, `.dountil()`, and `.foreach()`. They now run as Temporal child workflows, as they already did in `.then()` and `.parallel()`. Before, the run tried to call the nested workflow as an activity that did not exist.
