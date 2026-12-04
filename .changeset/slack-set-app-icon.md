---
'@mastra/slack': minor
---

Added `setIcon(agentId, iconUrl)` to `SlackProvider`, which updates the icon of an agent's existing Slack app, for example after the agent's avatar changes. Before, the icon could only be set with `iconUrl` when `connect()` created the app.

```typescript
await slack.setIcon('support-agent', 'https://example.com/avatar.png')
```
