---
'@mastra/core': patch
---

Fixed `CachingPubSub.subscribe()` replaying past events. When wrapping a transport that retains history (such as Redis Streams or Valkey Streams), subscribing without options delivered events published before the subscription. Plain fan-out subscriptions now start from the latest event, matching the documented live-only behavior. Passing `startFrom` explicitly, using a consumer `group`, and the replay APIs (`subscribeWithReplay`, `subscribeFromOffset`) behave as before.
