---
'@mastra/playground-ui': patch
---

`Sidebar.Sections` takes a `customizable` prop. When it's on, or with `reorderable`, the sidebar keeps a More row that opens Customize sidebar and applies the layout saved there. Left unset, it's on for sidebars with `moreLinks`, as before, and off for sidebars without them, which no longer get a More row holding only Customize sidebar. Pass `customizable={false}` to keep a sidebar at its default layout:

```tsx
<Sidebar.Sections sections={sections} customizable={false} />
```
