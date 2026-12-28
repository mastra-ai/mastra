---
'@mastra/laminar': patch
---

Fixed `lmnr.span.path` and `lmnr.span.ids_path` of spans created under a span rebuilt from another process leaving out that parent, which made Laminar show them as roots.
