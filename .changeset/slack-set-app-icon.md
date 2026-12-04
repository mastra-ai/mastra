---
'@mastra/slack': minor
---

Added `setIcon(agentId, iconUrl)` to `SlackProvider`, which updates the icon of an agent's existing Slack app, for example after the agent's avatar changes. Before, the icon could only be set with `iconUrl` when `connect()` created the app. `setIcon` takes an inline `data:image/png` or `data:image/jpeg` base64 URL, so the server never downloads an image from a caller-supplied address. It throws when the agent has no Slack app or Slack rejects the image.

```typescript
await slack.setIcon('support-agent', 'data:image/png;base64,iVBORw0KGgo...')
```

`SlackManifestClient.setAppIcon()` now throws when Slack rejects the icon, instead of only logging a warning. `connect({ iconUrl })` still finishes when the icon upload fails.
