---
'@mastra/factory': patch
---

Factory reads its Mastra Gateway credits (balance, whether the key is out of credits, and where to add more) from the gateway for the member's or organization's key its runs use (never the deployment's server key; runs on it show no credits state), falling back to Mastra billing only for v1 keys, which the gateway can't answer for (a v2 key the gateway doesn't answer for shows no credits state), so keys that route through the organization's own provider keys no longer show the out-of-credits notice. A Factory's session reads the credits of the key its runs use: the organization's for a Factory that runs on organization keys, the caller's own otherwise.
