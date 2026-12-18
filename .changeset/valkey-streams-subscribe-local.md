---
'@mastra/valkey-streams': patch
---

Fixed several subscription leaks and lost deliveries in `ValkeyStreamsPubSub`:

- Calling `unsubscribe()` or `close()` while the `subscribe()` for the same callback was still connecting left that subscription running, with a Valkey connection nothing would close. Both now wait for the subscribe and tear it down.
- Events that a reader fetched while its subscription was stopping were skipped. They are now delivered before `unsubscribe()` resolves.
- Calling `close()` right after an `unsubscribe()` that was not awaited closed the connection under that unsubscribe, which left a consumer group behind on the stream. `close()` now waits for it.
- Local-only events (`publish(topic, event, { localOnly: true })`) were lost when a handler threw or rejected. They are now retried with the same backoff and `maxDeliveryAttempts` limit as other events, and pending retries are cancelled on `unsubscribe()` and `close()`.
- A subscription without a `group` whose reader failed to connect left its consumer group behind on the stream. The group is now removed.
