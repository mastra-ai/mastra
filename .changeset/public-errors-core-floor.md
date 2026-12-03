---
'@mastra/deployer': patch
'@mastra/deployer-cloud': patch
'@mastra/deployer-cloudflare': patch
'@mastra/deployer-netlify': patch
'@mastra/deployer-sandbox': patch
'@mastra/deployer-vercel': patch
'@mastra/elysia': patch
'@mastra/express': patch
'@mastra/fastify': patch
'@mastra/hono': patch
'@mastra/koa': patch
'@mastra/nestjs': patch
'@mastra/next': patch
'@mastra/tanstack-start': patch
'@mastra/temporal': patch
'mastra': patch
---

These packages now require `@mastra/core >=1.88.0-0 <2.0.0-0`, the floor `@mastra/server` now has. With an older core, the server streamed a durable sub-agent's error to clients with its stack. Upgrade `@mastra/core` together with them, to `1.88.0` or newer. The `1.88.0-alpha.0` prerelease predates this fix.
