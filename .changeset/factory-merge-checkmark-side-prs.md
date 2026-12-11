---
'@mastra/factory': patch
---

A merged pull request no longer marks its Slack thread done (✅ on the first message) while another pull request the thread opened is still open. Merging a side pull request, such as a flaky-test fix the main pull request waits on, still posts the merge message but leaves the thread open until the last one merges.
