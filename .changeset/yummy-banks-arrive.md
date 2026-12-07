---
'@mastra/factory': patch
---

Factory no longer replays a whole run when the model provider rate-limits the request or the account is out of quota. The run now stops after the first attempt with a "Provider rate limit or quota reached" failure you can retry by hand once the limit resets, instead of repeating the same request until the attempts run out. Recovery guidance for a rate-limited run also suggests reducing the context or starting a new session when the provider says the request itself exceeds the allowance, alongside continuing, switching credential or switching model.

Model-layer retries, fallback and routing are unchanged.

Fixes #28696.
