---
'@mastra/playground-ui': minor
---

Customize sidebar now lets people arrange the whole sidebar, not only its optional links. Drag a link to reorder it or move it to another group, choose for any link whether it shows, sits in More or never shows, add, rename, reorder and delete their own groups, and reset to the default. Customize sidebar opens from the More row, which the last group gains when no group folds anything; links no longer have a right-click menu. Up and down chevrons move links and groups without dragging, and a link moved past the end of its group crosses into the next one.

Saved layouts keep the placements chosen before this release. `Sidebar.Sections` still takes `visibilityStorageKey`, so an app can give each person or view its own layout.
