---
'@mastra/factory': patch
---

Fixed Factory rewriting an app's own Work board. When an app stores its Work board for every project with `upsertBoard(board, { projects: 'all' })`, a new project gets the app's board. Another server starting up before that project's first load could apply Factory's Work board updates to it. Factory now marks a board as the app's while it holds the app's definition, whether seeding, `upsertBoard()` or Reset stored it, and its Work updates skip it. Resetting the board to Factory's Work takes the mark off, so later Work updates reach it again.
