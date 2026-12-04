---
'@mastra/playground-ui': patch
'@mastra/react': patch
---

The Factory board can now load its data before the board list answers. Call `prefetchBoardContent(queryClient, factory, { board, searchParams })` from `@mastra/playground-ui/domains/factory` as soon as the board id is known from the URL: it starts the board's cards, decisions, run queue, session activity, intake routes and filter options under the keys `BoardContent` reads, and loads the board's activity as soon as the filter options answer. `@mastra/react` exports `recentAuditEventsQueryOptions`, the read behind `useRecentAuditEvents`.
