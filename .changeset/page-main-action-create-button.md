---
'@mastra/playground-ui': minor
---

`CreateButton` is now the one look for a page's main action: a primary button at the default size with a `Plus` icon and the `C` shortcut. It no longer takes `variant` or `size`, so every page header shows its main action the same way. Remove those props where you pass them.

```tsx
// Before
<CreateButton variant="ghost" size="sm" tooltip="Create a dataset" onClick={openDialog}>
  New dataset
</CreateButton>

// After
<CreateButton tooltip="Create a dataset" onClick={openDialog}>
  New dataset
</CreateButton>
```
