---
'@mastra/observability': patch
---

Fixed exporters built on `TrackingExporter` dropping every span created under a span rebuilt from another process with `rebuildSpan`, such as the steps of a workflow run that executes in a different worker than the one that started the run. The rebuilt span now stands in as the parent; it is never ended or aborted by the process that did not start it.
