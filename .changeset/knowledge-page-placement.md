---
'@mastra/core': patch
---

Knowledge tools now tell agents to create a page inside a section by passing that section's `ref` as `parent` with a one-segment `key`, and that a page's `name` is only its title, never a path like `areas/x`. They also tell agents to link pages with the `ref` a Knowledge result or pinned page shows, as in `[[org:acme#policies/refund]]`, instead of `[[Page Name]]`. Previously agents could create a root page literally named with slashes and link to it by that name, which hid the mistake.

The tools now also flag these mistakes in their results, without failing the write. A `knowledge_page` create at the scope root with a key-shaped name (lowercase ASCII segments joined by `/`, like `runbooks/deploy`) still creates the page. It returns a `warning`: when the run can read the section the name's leading segments point to, and a page can still go under it, the warning names it and gives a move plus a rename, which keeps the page's id; otherwise it gives a generic nesting hint. Titles that aren't key-shaped, like `CI/CD` or `Q3/Q4 plan`, get no warning and no lookup. `knowledge_page` writes and `knowledge_note` adds return `unresolvedLinks` for `[[links]]` that don't resolve to one page the run can read, with the candidate refs for an ambiguous name, plus a `hint` on linking by ref. These are checked against the saved body, so after a `range` edit they cover the whole page, and a name matching several readable pages counts as resolved when exactly one is in the page's own scope, which is the scope stored links look in first. Moving and renaming a page, as a warning suggests, needs editor on it. A note mentioning an ambiguous name is now added instead of refused.

```ts
const result = await tools.knowledge_page.execute(
  { op: 'write', scope: 'org:acme', name: 'platform/areas/x' },
  context,
);
// result.warning: '... Section "org:acme#platform/areas" exists: move this page there with op "move", scope "org:acme", parent "org:acme#platform/areas", then edit its name to a plain title. ...'
```
