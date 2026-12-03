---
'@mastra/core': patch
'@mastra/observability': patch
---

Fixed agent calls on Cloudflare Workers failing with a 500 ("This promise was created by a request that has since ended") or hanging, after the request that started storage setup ended before setup finished. On Workers, each request now runs storage and observability storage setup itself until one attempt finishes, and later requests reuse that result. Node, Bun and Deno keep sharing a single setup run.
