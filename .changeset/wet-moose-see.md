---
'@mastra/inngest': patch
---

Fixed Inngest agents losing a resumed run's state when `cleanup()` was called on the original `stream()` result while the resumed run was still going. The resumed run now keeps working and finishes normally.
