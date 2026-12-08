---
'@mastra/playground-ui': patch
---

Opening a Knowledge sequence page in the Studio page tree now lists its first 5 items under it, in the sequence's own order: a timeline shows each item's time, a position sequence numbers them. A child page placed in the sequence keeps its own row in its slot, and "N more" with "Open list" opens the full list on the Page tab. A sequence with items keeps its expand arrow even when it has no child pages. Focusing a sequence in the graph shows the same first items in the page panel, or under the graph on a narrow screen.

The explorer fetches nothing for them: through a new optional `sequencePreviews` prop it reports the sequence pages it shows (`onIdsChange`), and the host passes their items back by page id (`states`). Sequence requests also take an optional `limit`.
