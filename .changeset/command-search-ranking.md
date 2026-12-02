---
'@mastra/playground-ui': minor
---

Command search now ranks results by how well they match, so the best match is listed first. Typing `ship` lists `Shipyard` before `Mothership`: a name that starts with the typed word ranks above one that only contains it, and a whole word ranks above part of one. Every typed word must still match. Groups reorder too, so the group holding the best match comes first. This applies to `Command` and `CommandDialog` alike; pass `filter` to use your own matching, or `shouldFilter={false}` to filter the list yourself.

The same ranking is available for any list through `@mastra/playground-ui/lib/search`:

```tsx
import { rankBySearch, scoreSearch } from '@mastra/playground-ui/lib/search';

rankBySearch(projects, query, project => project.name); // best match first, ties keep their order
scoreSearch('Shipyard', 'ship'); // 0 when it does not match, up to 1 for an exact match
```

Words passed to a `CommandItem` through `keywords` still find the item, but rank below a match in its own `value`. Use them for aliases and ids.

**Removed**

- `CommandPaletteDialog`, `CommandPaletteInput`, `CommandPaletteBody`, `CommandPaletteRail`, `CommandPaletteScope`, `CommandPaletteResults`, `CommandPaletteItem` and `CommandPaletteFooter` (`@mastra/playground-ui/components/CommandPalette`): use `CommandDialog` with `variant="inset"`. `CommandItemText` gives a row a second line, and `CommandKeyHints` fills the dialog's footer.

```tsx
<CommandDialog open={open} onOpenChange={setOpen} variant="inset" size="lg" showOverlay footer={<CommandKeyHints />}>
  <CommandInput placeholder="Search" />
  <CommandList scrollArea>
    <CommandGroup heading="Projects">
      <CommandItem value={`${project.name} ${project.id}`} keywords={['project']}>
        <IconFolder1 />
        <CommandItemText title={project.name} description={project.slug} />
      </CommandItem>
    </CommandGroup>
  </CommandList>
</CommandDialog>
```
