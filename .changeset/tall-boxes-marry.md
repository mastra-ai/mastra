---
'@mastra/playground-ui': patch
---

Fixed `Button variant="link"` without a link rendering an `<a>` with no href, which could not be focused with the keyboard and was not announced as a button. It now renders a real `<button>`; passing a link through `render` still renders a link.
