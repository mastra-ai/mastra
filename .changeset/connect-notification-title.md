---
'@mastra/playground-ui': patch
---

Connect event notifications now show "<Provider>: <eventType>" as their title, for example "Linear: Issue.update", instead of "connect / linear:Issue.update". When the subscription's handler failed, the title ends with "(handler failed)".
