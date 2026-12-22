---
'@mastra/playground-ui': patch
---

Fixed the Factory onboarding illustration drawing without its outlines, and empty-state art losing colors, in apps whose Tailwind build never references those colors itself. Their stylesheets now read the theme's own color variables.
