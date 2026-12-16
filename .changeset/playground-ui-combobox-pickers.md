---
'@mastra/playground-ui': minor
---

The model picker is now built on the Combobox parts, like every other picker with a search box, so its search row, rows, group labels and empty state match them. The picked model now shows a check, as in other comboboxes.

The Combobox parts also work as an inline list, without a popup (`<ComboboxRoot inline open>`), for lists inside a dialog or panel:

- `ComboboxSearch` takes `children`, shown at the end of the search row (for example an action button).
- `ComboboxList` takes `maxHeight`. It defaults to a menu's height; pass `none` for a list that fills a sized container.

```tsx
<ComboboxRoot inline open items={providers} onValueChange={connect}>
  <ComboboxSearch placeholder="Search providers" />
  <ComboboxEmpty>No providers match your search.</ComboboxEmpty>
  <ComboboxList maxHeight="none">
    {provider => <ComboboxItem key={provider.id} value={provider}>{provider.name}</ComboboxItem>}
  </ComboboxList>
</ComboboxRoot>
```
