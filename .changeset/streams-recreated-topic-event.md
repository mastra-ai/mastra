---
'@mastra/redis-streams': patch
'@mastra/valkey-streams': patch
---

Fixed a subscriber missing an event published right after `clearTopic()`, or after a stream expired. It happened when the new event got the same ID as the last one the subscriber had received, within the same millisecond.
