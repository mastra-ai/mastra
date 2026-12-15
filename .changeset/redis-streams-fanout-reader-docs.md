---
'@mastra/redis-streams': patch
---

Fixed the `client` option docs to describe how many reader connections the pubsub opens. Subscribers without a `group` that listen to the same topic on one pubsub instance share a single reader, and each grouped subscription gets its own. The reader for a topic closes when its last subscriber unsubscribes. The previous wording said every subscription opened its own reader, which overstated connection counts for capacity planning ([#32074](https://github.com/mastra-ai/mastra/issues/32074)).
