---
'@mastra/inngest': patch
---

Fixed `.foreach()` over a nested workflow losing items on resume. When each item suspends, resuming one no longer finishes the run early with the remaining items missing.
