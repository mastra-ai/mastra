---
'@mastra/core': patch
---

Fixed a session preference change, such as turning Auto-approve off, being undone when another server saved the session's preferences on a different thread with a clock that runs ahead. A preference save now counts as newer than every saved copy on the session's threads, so the next turn and a restart keep the latest change.
