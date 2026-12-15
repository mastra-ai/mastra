---
'@mastra/playground-ui': patch
---

Fixed the trace panel's span tree stretching and then snapping back when a span opens on the Traces page. The span column now grows in from the edge as the drawer widens, at the same pace, so the span tree keeps its width and the span details fade in beside it. Closing a span reverses this: the details fade out as the column shrinks with the drawer, with no gap on either side. You can still resize the span column by dragging its handle or with the arrow keys, and it remembers its width.
