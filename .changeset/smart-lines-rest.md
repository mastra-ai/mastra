---
'@mastra/core': patch
---

Fixed a resumed run calling a fallback model that had already failed. When a suspended run resumes, for example after a tool approval, and the agent's model list comes back in another order, the run continues on the model that was answering. This works for model entries that set an `id`. Entries without one resume by position, as before.
