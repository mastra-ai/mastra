---
'@mastra/core': patch
---

Fixed durable and evented agents dropping a tool call's `providerMetadata` from the `tool-error` chunk when the tool throws, is not found, or receives arguments that are not valid JSON. These chunks now carry the same `providerMetadata` as regular agents.
