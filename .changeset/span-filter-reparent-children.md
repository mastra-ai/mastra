---
'@mastra/observability': patch
---

Fixed orphaned child spans when `spanFilter` or a span output processor drops a span in the middle of a trace. The children now attach to the nearest exported ancestor. Before, they pointed to a span that exporters never received. See #29693.
