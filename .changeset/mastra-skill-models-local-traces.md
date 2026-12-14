---
'@mastra/core': patch
'@mastra/server': patch
---

Updated the bundled Mastra skill. Agents now verify every model ID with `provider-registry.mjs`, including ones they choose themselves, and use the recommended OpenAI, Anthropic, or Google default that `mastra init` writes when the user names no model. The skill also explains how to inspect local traces: pass `--url http://localhost:4111` to `mastra api trace list`, and configure observability storage with `MastraStorageExporter` so the local server records traces.
