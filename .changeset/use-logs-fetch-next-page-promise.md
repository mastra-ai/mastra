---
'@mastra/react': patch
---

`useLogs` now types `fetchNextPage` as returning a promise, as it already did at runtime, so you can pass it straight to `LogView.List`'s `onFetchNextPage`.
