---
'@mastra/observability': patch
'@mastra/core': patch
---

Model inference spans now carry the cost the provider reported for that model call in `costContext`. Before, the cost was only on the model generation span, as one total for all calls, so exporters could not show the cost of each call.
