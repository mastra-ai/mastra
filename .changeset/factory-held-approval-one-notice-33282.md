---
'@mastra/factory': patch
---

Fixed followers of a work item being told twice when a run ended on a call held for approval: the approval notice and the run-end backstop both reported the same gate. A run that ends on a held approval now reports its end after that call's approval notice, and a follower whose approval notice for the call already reached them is not sent the redundant blocked notice and wakeup. The approval notice stays the single report of the gate, and the run-end fallback still goes out whenever no notice reached the follower, when its delivery failed, and for a later run that waits on the same call. Fixes [#33282](https://github.com/mastra-ai/mastra/issues/33282).
