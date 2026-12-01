---
'@mastra/server': patch
'@mastra/hono': patch
'@mastra/deployer': patch
'@mastra/deployer-vercel': patch
---

Fixed thread titles never being saved on serverless deployments. Title generation runs after the response is sent, and Cloudflare Workers, Netlify, and Vercel stopped the request before it finished. The built-in agent routes (generate, stream, tool approval, resume, Responses API, A2A, and built-in MCP tools) now pass the platform's `waitUntil` to the agent, so background title generation completes.

The Hono adapter reads `waitUntil` from Cloudflare's execution context or Netlify's function context automatically. On Vercel, the generated entry passes it in. You can also set it yourself:

```ts
import { waitUntil } from '@vercel/functions'

const server = new MastraServer({ app, mastra, waitUntil })
```
