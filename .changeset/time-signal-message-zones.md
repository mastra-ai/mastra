---
'@mastra/core': minor
---

Added user time zones to `TimeSignalProvider`: it now also shows the time where each user is. Put the zone in `attributes.timeZone` on the message, and the provider adds a line for it to its `<current-time>` tag, after the configured zones.

```ts
agent.sendMessage(
  { contents: 'When should we meet?', attributes: { timeZone: 'Asia/Tokyo' } },
  { resourceId: 'user_123', threadId: 'thread_456' },
);
```

```xml
<current-time>
UTC: Tuesday, December 1, 2026 at 4:15 PM UTC
Asia/Tokyo: Wednesday, December 2, 2026 at 1:15 AM GMT+9
</current-time>
```

The model sees the attribute on the user's message. The provider also reads `metadata.timeZone`, on the signal or on an AI SDK UI message, when no attribute is set. At each step it reads the user messages in context, newest first. It adds up to 10 zones and checks at most 16 distinct values per step. When the set of zones changes, it adds a fresh snapshot. A zone drops out once its message leaves the context. Set `messageTimeZones: { max }` to change the limit, or `messageTimeZones: false` to show only the configured zones.
