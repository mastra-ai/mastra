---
'@mastra/core': patch
'@mastra/pg': patch
---

Fixed evented workflows on storage version 2 running a step a second time when a late duplicate of its start message arrived with a new event id after the step had already finished. The duplicate is now refused, as it already was on storage version 1.
