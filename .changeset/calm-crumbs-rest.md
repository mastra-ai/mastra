---
'@mastra/playground-ui': minor
---

Quieter breadcrumbs.

- `Breadcrumb` puts the same space on both sides of a thinner slash. Crumbs and their switcher are 24px tall with an 8px radius, so a name and its chevron hover as one height and shape.
- Every crumb's switcher shows an up-down chevron, so it reads as "switch" and not as "open". `crumbSwitcherTriggerProps` sets it.
- `Combobox` takes an `icon`, shown instead of the chevron at icon sizes: `<Combobox size="icon-sm" icon={<IconChevronGrabberVertical />} />`.
