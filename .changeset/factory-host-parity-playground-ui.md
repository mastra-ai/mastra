---
'@mastra/playground-ui': minor
---

The shared Factory session now behaves the same on hosts other than standalone Factory:

- **Model and thinking pickers on managed agents.** `ManagedAgentSessionProvider` lists the person's model packs, starts a session on their default pack, and sends their default thinking level when the session picks none. The host reads those defaults with `usePersonalModelDefaults` from `@mastra/react/hooks/factory` and passes them as the new required `personalDefaults` prop. A new session can switch model, pack or thinking level before its first message; the first message and the new thread both carry that pick. A handoff into a new thread starts it on the model the card picked.
- **Pack fallback on managed agents.** A managed agent runs one model per send, so the picker says that only the first model in each pack runs there. A host whose server falls back through a pack's models passes `modelFallback` to drop that note. If the person's model defaults can't be read, the picker and composer show the failure and a send stops instead of running on a guessed model.

```tsx
import { usePersonalModelDefaults } from '@mastra/react/hooks/factory';

<ManagedAgentSessionProvider personalDefaults={usePersonalModelDefaults()} {...sessionProps} />;
```

- **Tab title.** `SessionHost` takes an `appTitle` that ends the tab title (`"Notes | Mastra Platform"`), and leaving the session gives the page its previous title back.
- **Keyboard shortcuts.** `?` opens the shortcuts dialog wherever `OverlaysProvider` is mounted. Pass `globalSearch` to list the search shortcut, only on hosts that mount global search.
- **Session state.** `/settings` no longer prints `Factory: (none)` for a session that has no factory.
