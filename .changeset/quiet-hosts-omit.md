---
'@mastra/platform': patch
---

`PlatformBrowser` does not accept the new `args` launch option from `AgentBrowser`. Hosted browsers run remotely and can't take local Chromium launch flags, so passing `args` to `PlatformBrowser` is a type error.
