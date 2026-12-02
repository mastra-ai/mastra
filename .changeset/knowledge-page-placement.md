---
'@mastra/core': patch
---

Knowledge tools now tell agents to create a page inside a section by passing that section's `ref` as `parent` with a one-segment `key`, and that a page's `name` is only its title, never a path like `areas/x`. They also tell agents to link pages with the `ref` a Knowledge result or pinned page shows, as in `[[org:acme#policies/refund]]`, instead of `[[Page Name]]`. Previously agents could create a root page literally named with slashes and link to it by that name, which hid the mistake.

The tools now also flag these mistakes in their results, without failing the write. A `knowledge_page` create at the scope root with a key-shaped name (lowercase ASCII segments joined by `/`, like `runbooks/deploy`) still creates the page. It returns a `warning` saying to nest with `parent` and a one-segment `key`, and to move the page under the right parent, which needs `editor` on the scope. Titles that aren't key-shaped, like `CI/CD` or `Q3/Q4 plan`, get no warning. `knowledge_page` writes and `knowledge_note` adds return `unresolvedLinks` for `[[links]]` that don't resolve to one page the run can read, with the candidate refs for an ambiguous name, plus a `hint` on linking by ref. These are checked against the saved body, so after a `range` edit they cover the whole page, and a name matching several readable pages counts as resolved when exactly one is in the page's own scope, which is the scope stored links look in first. A note mentioning an ambiguous name is now added instead of refused.

```ts
const result = await tools.knowledge_page.execute(
  { op: 'write', scope: 'org:acme', name: 'platform/areas/x' },
  context,
);
// result.warning: '"platform/areas/x" was created at the root of org:acme; name is only a title, not a path. To nest a page, pass parent ... and a one-segment key. ...'
```
