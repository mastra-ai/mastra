---
'@mastra/core': patch
---

Fixed `CachingPubSub.subscribeFromOffset()` delivering events after the caller unsubscribed. Unsubscribing while the subscription is still being set up now stops the history replay and removes the transport subscription, instead of leaving the callback registered.
