---
'@mastra/factory': patch
---

Fixed Factory database reads getting slower as run history grows. Starting a run no longer loads every past run of the project, and looking up a card's runs or a queued start now uses an index. The indexes are added automatically the next time Factory starts.
