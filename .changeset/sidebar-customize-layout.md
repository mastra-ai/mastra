---
'@mastra/playground-ui': minor
---

`Sidebar.Sections` takes a `reorderable` prop. With it, Customize sidebar arranges the whole sidebar: drag a link by its grip to reorder it or move it to another group (a line shows where it lands, as on dashboards), or move it with the arrow keys from the grip; choose for any link whether it shows, sits in More or never shows; add, rename, reorder and delete groups; and reset to the default. Without it, Customize sidebar shows and hides the optional `moreLinks` as before, and now has Reset too.

Customize sidebar opens from More only: links no longer have a right-click menu, and the last group gains a More row when no group folds anything. Saved placements carry over.
