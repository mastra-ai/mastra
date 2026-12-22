---
mastracode: patch
---

Fixed model search in the Mastra Code terminal model picker. Models whose id contains every word you type now come first, so searching `opus` or `claude opus` lists the Claude Opus models instead of unrelated `openrouter/...` ones. Searches with a typo still find close matches below.
