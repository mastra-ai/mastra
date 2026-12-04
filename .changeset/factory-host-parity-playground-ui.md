---
'@mastra/playground-ui': minor
---

The shared Factory session now behaves the same on hosts other than standalone Factory:

- **Model and thinking pickers on managed agents.** `ManagedAgentSessionProvider` lists the person's model packs and starts a session on their default pack. A send uses the level the session picked, else the level of the first model in its pack, else the person's default thinking level. The host reads those defaults with `usePersonalModelDefaults` from `@mastra/react/hooks/factory` and passes them as the new optional `personalDefaults` prop; a host that passes none keeps today's session, with no packs and the built-in thinking default. A new session can switch model, pack or thinking level before its first message; the first message and the new thread both carry that pick. A handoff into a new thread starts it on the model the card picked.
- **Packs on managed agents.** A managed agent's send carries one model, so the picker says that only the first model in each pack runs there. If the person's model defaults can't be read, including on a later read after they loaded once, the picker and composer show the failure, and a send that depends on them stops instead of running on a guessed or stale model. A thread that picked its own model and thinking level still sends.

```tsx
import { usePersonalModelDefaults } from '@mastra/react/hooks/factory';

<ManagedAgentSessionProvider personalDefaults={usePersonalModelDefaults()} {...sessionProps} />;
```

- **Tab title.** `SessionHost` takes an `appTitle` that ends the tab title (`"Notes | Mastra Platform"`), and leaving the session gives the page its previous title back.
- **Keyboard shortcuts.** `?` opens the shortcuts dialog wherever `OverlaysProvider` is mounted. Pass `globalSearch` to list the search shortcut, only on hosts that mount global search.
- **Session state.** `/settings` no longer prints `Factory: (none)` for a session that has no factory.
- **Tailwind 4.3 or later.** The `tailwindcss` peer is now `^4.3.0`. Components use the `scrollbar-thumb-*` and `scrollbar-track-*` utilities that Tailwind added in 4.3.0, and a host on an older Tailwind silently drops those styles.
- **Long agent details wrap again.** Provider names, subagents, tools and workflows in the agent list used `overflow-wrap-anywhere`, which isn't a Tailwind class and produced no CSS. They now use `wrap-anywhere`, so long names break instead of overflowing.
- **Styling docs.** The README now says when to use `style.css`: only in an app that doesn't run Tailwind. An app with its own Tailwind v4 build imports `components.css` and `sources.css` instead, because loading both duplicates utilities and lets base classes override responsive variants.
