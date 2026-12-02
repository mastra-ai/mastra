---
'@mastra/core': patch
---

Knowledge tools now tell agents to create a page inside a section by passing that section's `ref` as `parent` with a one-segment `key`, and that a page's `name` is only its title, never a path like `areas/x`. They also tell agents to link pages with the `ref` a Knowledge result or pinned page shows, as in `[[org:acme#policies/refund]]`, instead of `[[Page Name]]`. Previously agents could create a root page literally named with slashes and link to it by that name, which hid the mistake.
