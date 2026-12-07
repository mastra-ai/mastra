---
'@mastra/factory': patch
---

Restored a user session's Factory project after a Factory restart. A rebuilt session recovered only its organization, so its Knowledge scopes silently dropped `project:<id>` and the agent filed project pages into the user's private scope instead. A rebuilt session now reads its project back from its source-control row, and new and rebuilt sessions in a project still start on their owner's default model.
