---
'@mastra/factory': minor
---

Added an experimental `experimentalCodeMode` option to `MastraFactory`, off by default. When set, Factory sessions get an `execute` tool that runs a JavaScript program calling the session tools, with each call following the session approval rules. The host's Mastra Code setting does not turn it on.

```ts
new MastraFactory({ storage, experimentalCodeMode: true });
```
