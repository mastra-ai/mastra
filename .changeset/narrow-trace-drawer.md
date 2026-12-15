---
'@mastra/playground-ui': patch
---

The trace drawer on the Traces page now opens at a width that fits its header, so the trace's details (what ran, its status, duration, tokens and cost) are no longer cut off. Opening a span widens it to half the page, or more on smaller screens, so the span tree keeps its width next to the span details.
