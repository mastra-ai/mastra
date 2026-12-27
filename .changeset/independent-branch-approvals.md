---
'@mastra/core': minor
'@mastra/memory': patch
'@mastra/server': patch
'@mastra/client-js': patch
---

Branching at or after a pending tool approval no longer prevents the parent from saving its decision. The child shares history up to the message before the first pending approval and copies subsequent messages through the requested point without waiting calls. If there is no preceding message, branching fails.

`branch.branchPointMessageId` identifies the actual shared point. Use the optional `copiedMessageIds` map to look up the child ID of a copied message, including the requested fork message. An entirely removed message has no entry. Branches with no copied messages omit the map. Existing branches do not change.
