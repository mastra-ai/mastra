---
'@mastra/playground-ui': patch
---

Made agent instruction blocks easier to drag: each block shows a surface on hover with its drag handle inside it, lifts off the page while dragged, and shared prompts sit on a tinted inset with an icon and their name instead of a colored line. `ContentBlock` sets `data-dragging` while its item is dragged.
