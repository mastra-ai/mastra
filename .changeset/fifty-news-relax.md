---
"@mastra/playground-ui": patch
---

Fixed swiping a page sideways on phones and tablets to reveal the sidebar when the page is laid out in resizable panels, as every Studio page is. The swipe only worked from the top bar; it now works from anywhere on the page. Sliders, resize handles, canvases and content that scrolls sideways still keep their own drags.
