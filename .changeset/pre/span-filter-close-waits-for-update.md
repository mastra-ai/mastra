---
'@mastra/observability': patch
---

Fixed a span update that could be lost in storage when `spanFilter` dropped the end of the span while a slow write of that update was still running.
