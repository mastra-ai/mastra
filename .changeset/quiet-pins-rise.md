---
'@mastra/connect': patch
'@mastra/platform': patch
'mastra': patch
---

These packages now require `@mastra/core` 1.92.0 or later, matching the channel providers, which need a core that supports the `dispatchAgent` option. If your project pins an older core, update it alongside these packages:

```diff
- "@mastra/core": "1.91.0"
+ "@mastra/core": "^1.92.0"
```
