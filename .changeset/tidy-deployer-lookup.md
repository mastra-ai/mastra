---
'@mastra/deployer': patch
---

`@mastra/deployer` no longer depends on `find-up-simple`. Its package manifest lookup now uses `empathic`, which it already depended on. `mastra build` still finds each workspace package's `package.json` the same way.
