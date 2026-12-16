---
'@mastra/playground-ui': minor
---

Dropdown rows now line up the same way in every menu.

- In Combobox options with a description, DropdownMenu `multiline` items and other two-line rows, the leading icon and the check sit on the name's line instead of the middle of both lines. Combobox does this by itself for any option with a description (`ComboboxItemDescription` or an option's `description`).
- The search row in Combobox, filter menus and the model picker starts at the same left edge as the option icons below it. `menuSearchClasses.header` is gone: use `menuSearchClasses.container`, which now has that inset.
- `DropdownMenu.Content` takes a `header` too (like `DropdownMenu.SubContent`), so a `DropdownMenu.Search` stays fixed above the options on the same grid.
- New `menuItemMultilineClass` for custom two-line rows built on the menu item recipe.
- New `indicator={false}` on `ComboboxItem` for an action row that never shows a check, instead of hiding the check slot with a class.

```tsx
<DropdownMenu.Content header={<DropdownMenu.Search aria-label="Search members" value={query} onChange={onChange} />}>
  {members.map(member => (
    <DropdownMenu.Item key={member.id}>{member.name}</DropdownMenu.Item>
  ))}
</DropdownMenu.Content>

<ComboboxItem value={useOwnKey} indicator={false}>
  Use your own key
</ComboboxItem>
```
