---
'@mastra/code-sdk': patch
---

Fixed a request giving up on a provider while one of its subscriptions was still free. When two requests ran at once on a subscription that hit its rate limit, the first moved to the next subscription and the second moved back to the limited one, then reported every account unavailable. Each request now keeps the subscription it started on, so both move to the next one.
