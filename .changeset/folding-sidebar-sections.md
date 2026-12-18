---
'@mastra/playground-ui': minor
---

Sidebar sections can fold, and "Show more" can sit as a row in the list. Both are opt-in; existing sidebars look the same.

- `Sidebar.NavHeader` takes `open`, `onOpenChange` and `controls`: its title becomes a toggle with a chevron, and a closed section hides its action.
- `Sidebar.NavFold` holds a section's rows and opens and closes them in place, animated. Closed rows can't take focus.
- `Sidebar.NavShowMore` takes `variant="row"`: a quiet nav row with a small ellipsis in the icon slot, so "Show N more" lines up with the labels above it.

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
