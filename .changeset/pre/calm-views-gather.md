---
'@mastra/playground-ui': minor
---

Improved the toolbar of Factory boards. It now reads in one line: how the cards are laid out, the open view, and what narrows it.

- **View menu:** the view's name opens the list of saved views, each with its layout and a summary of its filters. Rename, duplicate or delete a view from there.
- **Layout button:** picks the list or the columns, and the sort.
- **Chips:** each filter shows next to the filter button, in words: labels read "bug and voice" since a card needs both, sources read "GitHub or Linear". Click a chip to change it, or its × to remove it. A sort other than the default gets one too.
- **Save:** saves the filters, sort and layout as a view, with a suggested name. On a view you changed, it updates the view, saves a new one or undoes the changes. The filters move into the new view, so **All cards** goes back to every card.

If you build your own board from `@mastra/playground-ui/domains/factory`:

- `BoardPropertiesMenu` is replaced by `BoardLayoutMenu`, `BoardViewMenu`, `BoardFilterMenu`, `BoardFilterChip` and `BoardViewSave`. `BoardViewControls` puts them together.
- `boardViewControlsProps` replaces `boardPropertiesMenuProps`, with the same arguments and result.
- In `BoardViewState`, `saveAsView` takes the view's name and returns whether it was stored, `resetFilters` replaces `resetProperties`, `contentOf` and `allCardsLayout` are new, and `newViewSettings` is gone.
- `BoardViewControlsLayout` takes `view`, `changes` and `save` instead of `views` and `editor`.
- `SearchableBoardFilterContent` takes the popup to render in as `Content`.
- `PropertiesMenu` no longer takes `changes`, `variant` and `icon`.
- Removed `boardFilterValuesActive`.

```tsx
// Before
<BoardPropertiesMenu {...boardPropertiesMenuProps(view, fields, currentUserId)} />

// After
<BoardViewControls {...boardViewControlsProps(view, fields, currentUserId)} />
```

Also added:

- `suggestion` on `RenamePopover`, to name something new.
- `onOpenChangeComplete` on `DropdownMenu`, `header` on `DropdownMenu.Content` and `indicator` on `DropdownMenu.SubTrigger`.
- `add` on the result of `useSavedViews`, to save a view without opening it.
