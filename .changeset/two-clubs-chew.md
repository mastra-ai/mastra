---
'@mastra/deployer-cloudflare': patch
---

Fixed the `wrangler.jsonc` that `mastra build` writes to the project root. Its `execa` and `readable-stream` aliases pointed at stub files that do not exist next to it, so running `wrangler deploy` or `wrangler dev` from the project root could fail to bundle. It also replaced your own `alias` entries for `typescript`, `module`, and `node:module` with the built-in stubs. Every stub alias now points into `.mastra/output`, and aliases you pass to `CloudflareDeployer` win in both generated config files.
