---
'@mastra/playground-ui': minor
---

Added opt-in foldable sidebar sections, group rows that unfold their pages, and a row-style "Show more". Existing sidebars look the same.

- `Sidebar.NavHeader` takes `open`, `onOpenChange` and `controls`: its title becomes a toggle with a chevron, and a closed section hides its action.
- `Sidebar.NavFold` holds a section's rows and opens and closes them in place, animated. Closed rows can't take focus.
- `Sidebar.NavFoldAround` folds a section's rows but keeps the current one in sight while closed.
- `useSidebarSectionOpen(key, { defaultOpen, openOnMount })` keeps a section's or group's open state in this browser.
- `Sidebar.NavGroup` is a row that unfolds its pages in place under it, along a thin line under its icon. Closed, it lights up when one of its pages is current.
- `Sidebar.NavShowMore` takes `variant="row"`: a nav row a step quieter than the rows above it, with a small ellipsis in the icon slot, so "Show N more" lines up with the labels above it.

```tsx
const [open, setOpen] = useState(true);
const id = useId();

<Sidebar.NavSection aria-label="Agents">
  <Sidebar.NavHeader open={open} onOpenChange={setOpen} controls={id}>
    Agents
  </Sidebar.NavHeader>
  <Sidebar.NavFold id={id} open={open}>
    {agents.map(agent => (
      <Sidebar.NavLink key={agent.id} link={agent.link} />
    ))}
    <li>
      <Sidebar.NavShowMore variant="row" foldedCount={hidden} expanded={all} onExpandedChange={setAll} />
    </li>
  </Sidebar.NavFold>
</Sidebar.NavSection>;
```

```tsx
<Sidebar.NavList>
  <Sidebar.NavGroup
    title="Observability"
    icon={<MetricsIcon />}
    open={open}
    onOpenChange={setOpen}
    isActive={pages.some(isCurrent)}
  >
    {pages.map(page => (
      <Sidebar.NavLink key={page.url} link={page} isActive={isCurrent(page)} />
    ))}
  </Sidebar.NavGroup>
</Sidebar.NavList>
```
