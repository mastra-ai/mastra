---
'@mastra/playground-ui': patch
---

`Sidebar.Sections` takes a `customizable` prop, off by default. With it (or with `reorderable`), the sidebar always ends with a More row that opens Customize sidebar, and applies the layout saved there. Without it, the sidebar keeps its default layout and shows More only when it holds folded links, with no Customize sidebar.
