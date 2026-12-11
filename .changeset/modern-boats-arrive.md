---
'@mastra/factory': patch
---

Fixed Factory rewriting an app's own Work board. When an app stores its Work board for every project with `upsertBoard(board, { projects: 'all' })`, a new project gets the app's board. Another server starting up before that project's first load could apply Factory's Work board updates to it. Factory no longer records the app's Work as one it stored, so its Work updates skip that board.
