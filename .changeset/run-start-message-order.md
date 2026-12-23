---
'@mastra/memory': patch
---

Fixed replies moving behind a notification or other signal that arrived after the reply had started. The next run now loads them in the order the model already saw, so provider prompt caches keep matching.
