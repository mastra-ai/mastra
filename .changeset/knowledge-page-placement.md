---
'@mastra/core': patch
---

Knowledge tools now tell agents to create a page inside a section by passing that section's `ref` as `parent` with a one-segment `key`, and that a page's `name` is only its title, never a path like `areas/x`. They also tell agents to link pages with the `ref` a Knowledge result or pinned page shows, as in `[[org:acme#policies/refund]]`, instead of `[[Page Name]]`. Previously agents could create a root page literally named with slashes and link to it by that name, which hid the mistake.

The tools now also flag these mistakes in their results, without failing the write. A `knowledge_page` create at the scope root whose name contains `/` still creates the page. It returns a `warning` when a page the run can read already exists at the name's leading segments, naming that page and giving a move plus a rename, which keeps the page's id (links that use its old title or path may need updating). If only a shallower one exists, it names the pages to create under it, or says which segment can't be a key. Otherwise it warns only for key-shaped names like `runbooks/deploy`, never for titles like `CI/CD`. `knowledge_page` writes and `knowledge_note` adds return `unresolvedLinks` for `[[links]]` that don't resolve to one page the run can read, with the candidate refs for an ambiguous name, plus a `hint` on linking by ref. These are checked against the saved body, so after a `range` edit they cover the whole page, and a name matching several readable pages counts as resolved when exactly one is in the page's own scope, which is the scope stored links look in first. Moving and renaming a page, as a warning suggests, needs editor on it. A note mentioning an ambiguous name is now added instead of refused.

```ts
const result = await tools.knowledge_page.execute(
  { op: 'write', scope: 'org:acme', name: 'platform/areas/x' },
  context,
);
// result.warning: '... Section "org:acme#platform/areas" exists; move this page with op "move", scope "org:acme", parent "org:acme#platform/areas" ...'
```
