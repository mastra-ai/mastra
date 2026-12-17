---
'@mastra/playground-ui': minor
---

Restyled the sidebar and app frame.

- Added `LogoWithText`: the Mastra mark with the "mastra" letters, sized for a sidebar header. `mark` swaps in another mark.

  ```tsx
  <Sidebar.Header>
    <LogoWithText />
  </Sidebar.Header>
  ```

- Made the sidebar more compact: rows sit 9px from its edge (was 10px) and their icons and text 10px in from the row's edge (was 12px). Headings, Show more and the header's logo line up with them. The values are CSS variables, `--sidebar-outside` and `--sidebar-inside`, for an app's own rows to read: `px-(--sidebar-inside)`.
- Tightened the app frame's corners from 24px to 18px (`--studio-frame-radius` now defaults to `1.125rem`).
- Moved the sidebar header's search and collapse buttons closer to the edge (6px).
- Dimmed and shrank (14px) the chevron on sidebar rows that open a submenu, so it hints instead of competing with the label. Its color is a new token, `--hint-icon` (`text-hint-icon`), which keeps 3:1 contrast in both themes.
