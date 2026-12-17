---
'@mastra/playground-ui': minor
---

Improved breadcrumbs: they take less attention.

- Improved `Breadcrumb`: it puts the same space on both sides of a thinner slash. Crumbs and their switcher are 24px tall with an 8px radius, so a name and its chevron hover as one height and shape.
- Improved crumb switchers: each shows an up-down chevron, so it reads as "switch" and not as "open". `crumbSwitcherTriggerProps` sets it.
- Added `CrumbChevron`, that chevron for a crumb whose name and chevron are one button (the whole crumb opens a menu), with the same space at both ends: `<Crumb as="button">Acme<CrumbChevron /></Crumb>`.
- Added `icon` to `Combobox`, shown instead of the chevron at icon sizes: `<Combobox options={options} size="icon-sm" icon={<IconChevronGrabberVertical />} aria-label="Switch agent" />`.
