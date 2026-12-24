---
'@mastra/observability': patch
---

Fixed token usage being counted twice in traces when a resumed or approved tool streams text. The resumed run no longer records a second model call for the step that was suspended.
