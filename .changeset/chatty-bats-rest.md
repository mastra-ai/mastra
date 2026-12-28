---
"@mastra/playground-ui": minor
---

Added a `footer` to `Sidebar.NavFoldAround` for what goes under a section's rows while it's open, such as a Show more row. It opens and closes with the rows instead of appearing and disappearing at once.

```tsx
// Before
<Sidebar.NavFoldAround open={open} rows={rows} />
{open && <Sidebar.NavShowMore variant="row" foldedCount={2} expanded={all} onExpandedChange={setAll} />}

// After
<Sidebar.NavFoldAround
  open={open}
  rows={rows}
  footer={<Sidebar.NavShowMore variant="row" foldedCount={2} expanded={all} onExpandedChange={setAll} />}
/>
```
