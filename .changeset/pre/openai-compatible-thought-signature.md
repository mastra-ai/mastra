---
'@mastra/core': patch
---

Fixed Gemini 3 tool calls failing on the second step when served through an OpenAI-compatible provider such as Cloudflare AI Gateway. The thought signature from the first step is now sent back with the replayed tool call, so Gemini no longer rejects the request with "missing a thought_signature".
