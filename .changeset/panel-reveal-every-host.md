---
'@mastra/playground-ui': patch
---

Fixed the Factory session panel so it grows and shrinks smoothly in hosts other than standalone Factory. Before, its width and position jumped at once while its height and content were still animating, so the content spilled outside its container while the panel opened.
