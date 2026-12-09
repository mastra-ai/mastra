---
'@mastra/core': patch
---

Fixed evented workflows on storage version 2 running a step again when a late copy of an earlier step event arrived. With a store that guards steps (for example LibSQL or Postgres), such a copy is now refused as it already was on storage version 1. Before, a late copy of a finished step could run that step and the steps after it again, and a late copy of a nested workflow's end inside a loop could run the loop condition and the next iteration twice.
