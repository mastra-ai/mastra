---
'@mastra/playground-ui': patch
---

Redesigned agent instruction blocks to read as one document. Each block's actions (display conditions, save as prompt block, delete) now sit in one menu that shows on hover or focus, a block with conditions says so above its text, and blocks are added from one "Add block" button at the end, which puts the caret in the new block. `DisplayConditionsDialog` takes `open` and `onOpenChange` so a menu item can open it.
