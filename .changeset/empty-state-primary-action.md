---
'@mastra/playground-ui': minor
---

Added `primaryAction` to `EmptyState` and an `EmptyStatePrimaryAction` part, so an empty state's main step always renders as the primary button at the default size. Pass actions beside it (docs, support, recovery) in `actionSlot`.

```tsx
<EmptyState
  layout="split"
  titleSlot="No environments yet"
  primaryAction={<EmptyStatePrimaryAction onClick={create}>New environment</EmptyStatePrimaryAction>}
  actionSlot={<DocsButton />}
/>
```
