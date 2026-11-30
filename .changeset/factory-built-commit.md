---
'@mastra/factory': patch
---

When a session's sandbox is created from the environment build, the agent sees the commit each repository's setup ran at, and a warning when the session's checkout is at a newer commit, since build output and installed dependencies may then be out of date.
