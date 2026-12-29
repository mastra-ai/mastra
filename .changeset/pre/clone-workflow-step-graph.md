---
'@mastra/core': patch
---

Fixed `cloneWorkflow()` producing a workflow with an empty definition. Clones ran correctly but reported zero steps, an empty `stepGraph`, empty `serializedStepGraph` in run snapshots, and dropped nested workflow steps (including the suspended child step) from run details. Clones now carry the original's steps and serialized step graph, so the workflow list, workflow details, and run history match the original.
