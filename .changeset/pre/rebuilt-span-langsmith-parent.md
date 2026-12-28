---
'@mastra/langsmith': patch
---

Fixed spans created under a workflow run rebuilt from another process being dropped. They now post as children of the run the other process posted, in one LangSmith trace.
