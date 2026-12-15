---
'@mastra/core': patch
---

Fixed durable and evented agents saving custom data parts before output processors ran. When a processor with `processDataParts` redacts or drops a non-transient `data-*` part written by a tool, `processInputStep`, `processLLMRequest`, `processLLMResponse`, `processToolResult`, or `processOutputStep`, the thread now stores the redacted part, or nothing when it is dropped, matching what was streamed and what the regular agent saves.
