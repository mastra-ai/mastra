---
'@mastra/react': minor
---

Added `useEditBoardMutation` and `useCanEditBoard` to change one thing on a Factory board without opening its settings: the board's name or icon, or a phase's name, icon or automatic start. The change shows at once and is undone if the server refuses it. Edits to the same board save one after the other, so quick changes no longer conflict.

```ts
const canEdit = useCanEditBoard(factoryId, 'work');
const editBoard = useEditBoardMutation(factoryId, 'work');

editBoard.mutate({ name: 'Delivery' });
editBoard.mutate({ phase: { id: 'planning', name: 'Design' } });
```

`useBoardContent` now returns `actions.editPhase` for people who can edit the board.
