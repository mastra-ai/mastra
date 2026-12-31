---
'@mastra/ai-sdk': patch
---

Fixed `chatRoute` returning a 500 (`params.requestContext?.get is not a function`) when the request body includes `requestContext`. The plain JSON object is now turned into a `RequestContext` before the route reads it, so per-request context sent over HTTP works again.
