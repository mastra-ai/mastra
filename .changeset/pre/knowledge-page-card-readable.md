---
'@mastra/playground-ui': patch
---

Improved Knowledge hover cards. They show the page's name, where it lives in page names (Acme › Support), then its kind as a badge with its child and link counts, instead of the raw page address. This applies in the graph and on page links in chat.

`KnowledgePageCard` no longer takes `pageRef`. Pass `path` instead:

```tsx
// Before
<KnowledgePageCard name="Refunds" kind="Page" pageRef="org:acme#policies/refunds" />
// After
<KnowledgePageCard name="Refunds" kind="Page" path="Acme › Policies" />
```
