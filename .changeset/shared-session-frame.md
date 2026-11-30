---
'@mastra/playground-ui': patch
---

Factory's session frame (header with title, stage bar and actions, plus the floating session panel and its toggle) is now in `@mastra/playground-ui/domains/factory`. Hosts pass their own workspace viewer through `renderViewer`; without one the panel shows the page overview.
