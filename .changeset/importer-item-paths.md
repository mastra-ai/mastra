---
'@mastra/core': minor
---

Knowledge importer items accept an optional `path` of key segments (`['agents', 'tools']`) that says where the item sits under the binding's target. The host refuses as `invalid` a path sent with `parent` or `fallbackParent`, an empty path or segment, a segment whose page key would be longer than 512 characters, a path deeper than a page can sit, and any `sourceId` starting with the reserved `~path:` prefix. Stores report `supportsPageRekey` when they can change a page's key; until placement by path lands, every item with a path is refused and the host warns once per run when the store can't re-key.
