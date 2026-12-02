---
'@mastra/playground-ui': patch
---

Fixed scrollbars in dropdowns, selects, comboboxes, menus and pickers running into the popup's rounded corners. Every popup now shares one scrollbar: a thin bar whose ends stay clear of the corners, with the same room on both sides of the rows whether the list scrolls or not, and no fade at the list's edges. `CommandList`'s `scrollAreaMask` and `ScrollAreaViewport`'s `render` no longer do anything.
