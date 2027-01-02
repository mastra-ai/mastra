---
'@mastra/core': patch
---

Fixed Anthropic prompt caching misses after a deferred `web_search` result. When Anthropic returned a hosted tool's result in the response after a client tool call, Mastra rewrote the earlier assistant message to contain the result, so every following request changed an already-cached prefix. The deferred result is now sent in the response that actually returned it, so later requests only append to the previous prompt. Threads saved before this fix still rewrite the earlier message once, because their stored results carry no deferred marker.
