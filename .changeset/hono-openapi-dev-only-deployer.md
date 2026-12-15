---
'@mastra/deployer': patch
---

The Mastra server no longer loads `hono-openapi` at runtime. Routes are still tagged with the same OpenAPI metadata, so tools that read it, such as `hono-openapi`'s `generateSpecs`, keep working.
