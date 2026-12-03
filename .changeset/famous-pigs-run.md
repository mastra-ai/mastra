---
'@mastra/playground-ui': minor
---

Added an `icon` slot to `ComboboxChip` and a `maxLines` limit to `ComboboxChips`.

- `icon` shows a logo or avatar before the chip label. Chips without one look the same as before.
- `maxLines` (3 by default) folds the chips past that many lines into a "+N more" chip that opens the list. Pass `Infinity` to show every chip. In a very narrow field it shortens to "+N", and the chips field is at least 100px wide, so a narrower column overflows instead of squeezing it.

```tsx
<ComboboxChips maxLines={2}>
  <ComboboxChip icon={<ProviderLogo providerId="openai" />}>gpt-5.5</ComboboxChip>
</ComboboxChips>
```
