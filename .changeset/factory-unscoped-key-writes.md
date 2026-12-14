---
'@mastra/factory': patch
---

Platform API keys without a scope work in the Factory again. Factory 0.33.0 refused any key that wasn't scoped to the Factory, but Platform users can't create scoped keys yet, so every org key got a 403 on `/api/mcp`. An unscoped key now gets member access: it can read and work in the Factory, but can't change the Factory's settings.
