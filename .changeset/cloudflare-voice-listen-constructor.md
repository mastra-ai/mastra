---
'@mastra/voice-cloudflare': patch
---

`CloudflareVoice.listen()` now uses the `listeningModel` passed to the constructor. Previously it ignored that model and account ID and always called `@cf/openai/whisper-large-v3-turbo` unless the call itself passed `options.model`. A per-call `options.model` or `options.account_id` still overrides the constructor, and `CLOUDFLARE_ACCOUNT_ID` is still the last fallback.

A REST `listen()` call with no account ID from any of those sources now throws a clear error instead of sending a request with an undefined account ID.
