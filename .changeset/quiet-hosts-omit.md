---
'@mastra/platform': patch
---

`PlatformBrowser` no longer accepts the `args` launch option from `AgentBrowser`. Hosted browsers run remotely and never received those Chromium flags, so passing `args` is now a type error instead of being silently ignored.
