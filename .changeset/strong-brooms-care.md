---
'@mastra/playground-ui': minor
---

Added a shared Factory New board form. `NewBoardForm`, `NewBoardAdminOnlyNotice` and the `useNewBoard` data hook are now exported from `@mastra/playground-ui/domains/factory`, so every Factory host shows the same form. The host decides what an unknown permission shows, where Cancel goes and what opens once the board exists.

```tsx
import { NewBoardAdminOnlyNotice, NewBoardForm, useNewBoard } from '@mastra/playground-ui/domains/factory';

function NewBoard({ factoryProjectId }: { factoryProjectId: string }) {
  const { access, ...form } = useNewBoard(factoryProjectId);
  if (access.isPending) return null;
  if (access.canEdit === false) return <NewBoardAdminOnlyNotice />;
  return <NewBoardForm {...form} onCreated={key => openBoardSettings(key)} cancelHref="/factory" LinkComponent="a" />;
}
```
