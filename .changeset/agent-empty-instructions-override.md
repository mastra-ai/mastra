---
'@mastra/core': patch
---

Fixed `instructions: ''` on `generate()` and `stream()` falling back to the agent's default instructions. An explicit empty string now overrides the default for that call, on `Agent` and `DurableAgent`. Omitting `instructions` still uses the default.
