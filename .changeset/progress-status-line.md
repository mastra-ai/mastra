---
'@mastra/playground-ui': minor
---

Added a setup state to `EmptyState` for screens that wait on a long setup (provisioning a database, creating storage). Pass the steps as `progress`: the controls (`actionSlot` and `statusSlot`) fade out together and one status line takes their place, with a spinner and the steps rolling from one to the next with a blur and shimmer. The area keeps its height, a long step fades at its edge instead of wrapping, and screen readers hear each step. This replaces turning the setup button into a disabled "Setting up" button.

```tsx
<EmptyState
  titleSlot={settingUp ? 'Setting up workspaces' : 'Give every environment a file system'}
  actionSlot={<Button onClick={setUp}>Set up workspaces</Button>}
  statusSlot="Adds a storage bucket to each environment."
  progress={settingUp ? ['Creating storage buckets…', 'Mounting the file system…', 'Almost ready…'] : undefined}
/>
```

Also added `ProgressStatus` (that status line on its own) and `RollingText` (text that rolls to its new words with a blur, with an optional shimmer). The motion is the one Factory's activity line has.
