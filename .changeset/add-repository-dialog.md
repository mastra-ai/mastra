---
'@mastra/playground-ui': minor
---

Replaced `AddRepositoryDrawerContent` with `AddRepositoryDialog`, which picks a repository in a centered dialog and becomes a bottom sheet on phones. Pass `open` and `onOpenChange` instead of wrapping it in a `Drawer`.

```tsx
<AddRepositoryDialog open={adding} onOpenChange={setAdding} repositories={options} … />
```
