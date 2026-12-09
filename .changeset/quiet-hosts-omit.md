---
'@mastra/platform': patch
---

`PlatformBrowser` does not support the new `args` launch option from `AgentBrowser`. Hosted browsers run remotely and can't take local Chromium launch flags, so `args` is left out of `PlatformBrowser` options and passing it directly in the options object is a type error.
