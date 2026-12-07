---
'@mastra/core': patch
'@mastra/observability': patch
---

Fixed agent calls on Cloudflare Workers failing with a 500 ("This promise was created by a request that has since ended") or hanging, after the request that started storage setup ended before setup finished. On Workers, each request now runs the storage setup that Mastra core and the observability storage exporter manage itself until one attempt succeeds, and later requests reuse that result. A failed attempt isn't kept, so the next request tries again. Node, Bun and Deno keep sharing a single setup run. Store adapters that cache their own setup promise (LibSQL, PostgreSQL, DynamoDB, Oracle, Spanner) keep that cache, so this fix doesn't reach them yet.
