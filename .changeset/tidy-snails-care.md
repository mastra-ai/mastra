---
'@mastra/playground-ui': patch
---

Fixed trace and span dashboard charts over 7 or 14 days failing with "Couldn't load this data". These charts now show as many of their top groups as the server allows instead of erroring, and say "Showing the top N" when some groups were left out. Fixes [#32804](https://github.com/mastra-ai/mastra/issues/32804).
