---
"@mastra/playground-ui": patch
---

Fixed the sidebar's folding groups and sections sliding their rows in from the middle as they open and close. The rows now stay in place under their heading while the space for them opens, a closed group or section no longer adds height, rows around the current one no longer jump by a pixel when a section starts to open or close, and every fold's chevron turns on the same curve as its rows.
