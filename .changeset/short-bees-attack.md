---
'@mastra/agent-browser': minor
---

Added `args` to `AgentBrowser` so apps can pass extra Chromium launch flags when it launches a local browser.

```ts
const browser = new AgentBrowser({ args: ['--lang=en-US'] });
```

Launch flags apply to both `shared` and `thread` scope and are ignored when connecting to an existing browser with `cdpUrl`. Treat them as trusted application configuration, not model or request input.
