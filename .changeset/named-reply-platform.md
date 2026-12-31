---
'@mastra/playground-ui': minor
---

Transcripts now show Discord with its name and logo. Set `replyPlatform` to say where a thread's `reply_in_thread` calls post. Without it, they still say Slack.

```tsx
<TranscriptSlotsProvider slots={{ replyPlatform: 'discord' }}>
  <TranscriptEntries entries={entries} onApprove={onApprove} onRespond={onRespond} />
</TranscriptSlotsProvider>
```

Added `DiscordIcon`.
