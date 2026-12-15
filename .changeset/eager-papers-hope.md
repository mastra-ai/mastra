---
'@mastra/observability': minor
---

Added a `reader` option to `Observability`. A reader answers your app's observability API (which Studio reads) from somewhere other than local storage, such as `project.getObservabilityReader()` from `@mastra/platform`.
