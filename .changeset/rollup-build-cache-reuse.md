---
'@mastra/deployer': patch
---

Reuse Rollup transform caches across the dependency-analysis entries of a single `mastra build`, so shared workspace and dependency sources are transformed once per run instead of once per entry.

Fixes #31870.
