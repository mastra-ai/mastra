---
'@mastra/factory': patch
---

Factory asks the Mastra Gateway whether its key is out of credits, so keys that route through the organization's own provider keys no longer show the out-of-credits notice. A Factory's session reads the credits of the key its runs use: the organization's for a Factory that runs on organization keys, the caller's own otherwise.
