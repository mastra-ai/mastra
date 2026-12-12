---
'@mastra/code-sdk': patch
'mastracode': patch
---

Fixed custom slash commands being listed in a different order on runtimes that do not sort directory listings, such as Bun. Commands in a directory are now always loaded in file name order.
