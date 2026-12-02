---
'@mastra/code-sdk': patch
'mastracode': patch
---

Errors now show the model, HTTP status and provider reason when a streamed model call or a sub-agent fails, for example `[claude-opus-4-5 · HTTP 503 · Overloaded]`. Thread subscribers no longer receive the provider's request URL, so the reason and model take its place.
