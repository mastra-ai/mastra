---
'@mastra/slack': minor
---

Added `setIcon(agentId, iconUrl)` to `SlackProvider`, which updates the icon of an agent's existing Slack app, for example after the agent's avatar changes. Before, the icon could only be set with `iconUrl` when `connect()` created the app. `setIcon` takes an inline `data:image/png` or `data:image/jpeg` base64 URL, so the server never downloads an image from a caller-supplied address. It throws when the agent has no Slack app or Slack rejects the image.

```typescript
await slack.setIcon('support-agent', 'data:image/png;base64,iVBORw0KGgo...');
```

Fixed app icons never reaching Slack: `SlackManifestClient.setAppIcon()` sent the image under a field Slack ignores, so `connect({ iconUrl })` left the default icon. `setAppIcon()` also accepts `{ throwOnError: true }` to throw when Slack rejects the icon. By default it still logs a warning, and `connect()` still finishes when the icon upload fails.
