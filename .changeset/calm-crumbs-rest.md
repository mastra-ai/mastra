---
'@mastra/playground-ui': minor
---

Quieter breadcrumbs.

- `Breadcrumb` puts the same space on both sides of a thinner slash. Crumbs and their switcher are 24px tall with an 8px radius, so a name and its chevron hover as one height and shape.
- Every crumb's switcher shows an up-down chevron, so it reads as "switch" and not as "open". `crumbSwitcherTriggerProps` sets it.
- `CrumbChevron` is that chevron for a crumb whose name and chevron are one button (the whole crumb opens a menu), with the same space at both ends: `<Crumb as="button">Acme<CrumbChevron /></Crumb>`.
- `Combobox` takes an `icon`, shown instead of the chevron at icon sizes: `<Combobox size="icon-sm" icon={<IconChevronGrabberVertical />} />`.
