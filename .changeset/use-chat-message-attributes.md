---
'@mastra/react': minor
---

Added `attributes` to `useChat().sendMessage`. They go out with the user message on the thread-signals path and show on the user message tag the model sees. Use them to tell the agent the user's time zone, so a `TimeSignalProvider` on the agent can show the user's local time.

```tsx
const { sendMessage } = useChat({ agentId, threadId, resourceId, enableThreadSignals: true });

await sendMessage({
  message: 'When should we meet tomorrow?',
  threadId,
  attributes: { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
});
```

The legacy `stream`, `generate` and `network` routes have no attributes field, so attributes are not sent there.
