---
'@mastra/server': patch
---

Fixed Cloudflare Workers with a compatibility date before 2026-11-17 failing to start when they import `@mastra/server` (for example through `@mastra/hono`) with the error "The argument 'path' must be a file URL object, a file URL string, or an absolute path string. Received 'undefined'". You no longer need to alias `module` in your Wrangler or Vite configuration.
