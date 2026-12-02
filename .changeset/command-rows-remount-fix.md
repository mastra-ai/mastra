---
'@mastra/playground-ui': patch
---

Fixed a crash in command search when a search starts: the list no longer remounts its rows while a search runs, which could make cmdk sort before its groups re-registered and throw `Cannot read properties of undefined (reading 'forEach')`. Rows still return to their source order when the search is cleared, including when a host clears a controlled `CommandInput` through its `value`.
