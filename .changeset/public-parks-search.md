---
'@mastra/factory': patch
---

MastraFactory now refuses to start when `experimentalWorkflowStorageV2` is on but the storage adapter doesn't support workflow storage v2. Before, the error only appeared on the first board or environment build run.
