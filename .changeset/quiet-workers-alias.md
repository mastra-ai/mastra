---
'@mastra/deployer-cloudflare': patch
---

Fixed JSON Schema tool validation in Workers built with `CloudflareDeployer` ([#14503](https://github.com/mastra-ai/mastra/issues/14503)). Tools whose input schema is JSON Schema, and MCP tools, failed with "Code generation from strings disallowed for this context". The deployer now builds Workers with a JSON Schema validator that runs on Workers.
