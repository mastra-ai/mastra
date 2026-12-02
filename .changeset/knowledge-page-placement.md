---
'@mastra/core': patch
---

Knowledge tools now tell agents to create a page inside a section by passing that section's `ref` as `parent` with a one-segment `key`, and that a page's `name` is only its title, never a path like `areas/x`. They also tell agents to link pages with the `ref` a Knowledge result or pinned page shows, as in `[[org:acme#policies/refund]]`, instead of `[[Page Name]]`. Previously agents could create a root page literally named with slashes and link to it by that name, which hid the mistake.

The tools now also flag these mistakes in their results. A `knowledge_page` create that puts a page at the scope root with a path-like name still creates it, and returns a `warning` saying how to nest it. If a page already sits at the name's leading segments, the warning names it. `knowledge_page` writes and `knowledge_note` adds return `unresolvedLinks` for `[[links]]` that match no page the run can read, with a `hint` on how to link by ref.

```ts
const result = await tools.knowledge_page.execute(
  { op: 'write', scope: 'org:acme', name: 'platform/areas/x' },
  context,
);
// result.warning: 'Section "org:acme#platform/areas" exists: move this page there ...'
```
