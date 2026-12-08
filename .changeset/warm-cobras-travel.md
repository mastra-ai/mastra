---
'@mastra/cloudflare-d1': patch
---

Fixed npm install failing with ERESOLVE when `@mastra/cloudflare-d1` is installed next to current `wrangler`, `@cloudflare/vite-plugin` or the `cf` CLI. The `@cloudflare/workers-types` peer now accepts v4 and v5, so you no longer need `--legacy-peer-deps`. Current `wrangler` needs `@cloudflare/workers-types` v5, so if your project pins v4 directly, upgrade it to v5 as well.
