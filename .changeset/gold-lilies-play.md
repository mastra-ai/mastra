---
'@mastra/server': patch
'@mastra/client-js': patch
---

Typed multi-turn experiment results in the API: an agent result output can now be a conversation (`{ version: 1, turns: [{ input, output }] }`) as well as a single reply.
