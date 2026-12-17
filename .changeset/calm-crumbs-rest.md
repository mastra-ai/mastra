---
'@mastra/playground-ui': patch
---

Quieter breadcrumbs and sidebar rows.

- `Breadcrumb` puts the same space on both sides of a softer slash.
- Every crumb's switcher shows an up-down chevron, so it reads as "switch" and not as "open". `crumbSwitcherTriggerProps` sets it.
- Hovering a sidebar row only tints its background. White text is now the page you're on, and nothing else.
