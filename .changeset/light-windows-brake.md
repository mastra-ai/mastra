---
'@mastra/core': patch
---

Evented workflows on storage v2 no longer load a step's previous result from storage when the step starts. The store now marks the previous step as continued itself, through the new `appendWorkflowRunEntriesContinuing` storage method, so large step results are no longer read and written back on every step start. Stores that don't override the method load the result and write it back, as before.

The step guard no longer mistakes a workflow step named like an `Object.prototype` member, such as `constructor`, for a stored step.
