---
'@mastra/core': patch
---

`knowledge_page` now builds the tree for a path in a new page's `name`. Creating `runbooks/deploy` makes a page titled `deploy` under `runbooks`, below `parent` or at the scope root. A parent already at that key path is reused, and a missing one is created with an empty body. The new page takes `key` when given, else its title's key. Agents previously had to find or create each parent and pass it as `parent`. When they put the path in `name` instead, they got one root page literally titled `runbooks/deploy`.

**Behavior change:** on create, `/` in `name` always means a path. `CI/CD` now creates `CD` under a page `CI`, where it used to create one page titled `CI/CD`. To keep a `/` in a title, create the page and then rename it: edits treat `name` as a plain title.

A path is refused before anything is written when it has an empty or blank segment (`a//b`, `/a`, `a/`), a page key longer than 255 characters (the parents' keys and the new page's), a returned `ref` longer than the 512 UTF-16 units a `[[link]]` can reach, or more than 10 levels below the scope. It's also refused when `parent` or one of its parents has no key, when a page already sits at that key path, or when the new page's `key` or `description` would be refused. Each segment is trimmed, so `CI / CD` makes `CD` under `CI`, then keyed as the importer keys path folders. These checks and the walk down the path are the importer's, now shared through one helper. On stores with transactions (Postgres, LibSQL, in-memory) the parents and the page are written in one transaction. A failed create there writes nothing. On stores without transactions, a store error after some parents were made leaves those parents. Two creates that need the same missing parent at once share one parent, and two creates of the same page at once leave one page and refuse the other as already existing.

The tool prompt now says to put a path in `name` to nest a page, and to link pages with the `ref` a Knowledge result or pinned page shows, as in `[[org:acme#policies/refund]]`, instead of `[[Page Name]]`. `knowledge_page` writes and `knowledge_note` adds return `unresolvedLinks` for `[[links]]` that don't resolve to one page the run can read, with the candidate refs for an ambiguous name, plus a `hint` on linking by ref. These are checked against the saved body, so after a `range` edit they cover the whole page. A name matching several readable pages counts as resolved when exactly one is in the page's own scope, which is the scope stored links look in first. A note mentioning an ambiguous name is now added instead of refused.

```ts
const result = await tools.knowledge_page.execute({ op: 'write', scope: 'org:acme', name: 'runbooks/deploy' }, context);
// result.page.name: 'deploy'
// result.page.ref: 'org:acme#runbooks/deploy'
```
