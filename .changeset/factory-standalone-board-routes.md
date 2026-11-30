---
'@mastra/factory': minor
---

Added standalone route classes for the board catalog (`BoardCatalogRoutes`), work items (`BoardWorkItemRoutes`) and live state (`BoardLiveStateRoutes`, for decisions and the run queue). They need only Factory storage, so a server other than Factory's own app can serve a Factory board. Factory's `WorkItemRoutes` now delegates to them.
