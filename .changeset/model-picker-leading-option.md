---
'@mastra/playground-ui': minor
---

Added `leadingOption` to `ModelPicker`: a choice listed first, above the models, such as "Auto". It shows a checkmark while `selected` is true, stays in the list while a search matches its label, and closes the picker when picked.

```tsx
<ModelPicker
  providers={providers}
  value={onAuto ? undefined : value}
  onValueChange={pick}
  leadingOption={{ label: 'Auto', selected: onAuto, onSelect: () => pick('auto') }}
/>
```
